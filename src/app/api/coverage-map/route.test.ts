import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import { computeCoverage, createCoverageGraphSnapshot } from "@/lib/wiki/coverage/coverage";
import type { CoverageGraph } from "@/lib/wiki/coverage/coverage";

const target = vi.hoisted(() => ({ cwd: "/coverage-repo", wikiDir: "/coverage-repo/.codewiki" }));
const build = vi.hoisted(() => ({ buildCoverageGraph: vi.fn() }));

vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: async () => target,
}));
vi.mock("@/lib/wiki/coverage/coverage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/coverage/coverage")>()),
  buildCoverageGraph: build.buildCoverageGraph,
}));

const { GET } = await import("./route");

function fixture(): CoverageGraph {
  const map = buildRoutingMap([]);
  const edges: import("@/lib/code/graph/imports").ImportEdge[] = [];
  const report = computeCoverage({ universe: ["src/a.ts"], edges, map });
  return { report, edges, map };
}

describe("GET /api/coverage-map snapshot handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    target.cwd = "/coverage-repo";
    target.wikiDir = "/coverage-repo/.codewiki";
    build.buildCoverageGraph.mockResolvedValue(fixture());
  });

  it("uses an exact snapshot without rebuilding or re-running git identity", async () => {
    const graph = fixture();
    const token = createCoverageGraphSnapshot(graph, target);
    const response = await GET(
      new NextRequest(`http://localhost/api/coverage-map?node=outside:all&snapshot=${token}`),
    );
    expect(response.status).toBe(200);
    expect(build.buildCoverageGraph).not.toHaveBeenCalled();
    expect((await response.json()).snapshotToken).toBe(token);
  });

  it("rebuilds on a target-mismatched handle and returns a replacement", async () => {
    const token = createCoverageGraphSnapshot(fixture(), target);
    target.cwd = "/another-repo";
    target.wikiDir = "/another-repo/.codewiki";
    const response = await GET(
      new NextRequest(`http://localhost/api/coverage-map?node=outside:all&snapshot=${token}`),
    );
    expect(response.status).toBe(200);
    expect(build.buildCoverageGraph).toHaveBeenCalledTimes(1);
    expect((await response.json()).snapshotToken).not.toBe(token);
  });

  it("does not retain a failed rebuild, so the next request retries", async () => {
    build.buildCoverageGraph
      .mockRejectedValueOnce(new Error("transient graph failure"))
      .mockResolvedValueOnce(fixture());
    const request = () =>
      GET(
        new NextRequest(
          "http://localhost/api/coverage-map?node=outside:all&snapshot=missing-token",
        ),
      );
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await request()).status).toBe(500);
    failed.mockRestore();
    expect(build.buildCoverageGraph).toHaveBeenCalledTimes(1);

    const response = await request();
    expect(response.status).toBe(200);
    expect(build.buildCoverageGraph).toHaveBeenCalledTimes(2);
  });
});
