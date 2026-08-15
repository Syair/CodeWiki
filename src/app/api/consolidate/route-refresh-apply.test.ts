import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const root = "/tmp/consolidate-refresh-apply";
const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
  markConsolidated: vi.fn(),
}));
const coverage = vi.hoisted(() => ({
  buildCoverageGraph: vi.fn(),
  buildCoverageReport: vi.fn(),
}));
const refresh = vi.hoisted(() => ({
  buildAreaRefreshPlan: vi.fn(),
  areaRefreshToken: vi.fn(),
}));
const apply = vi.hoisted(() => ({ applyAreaRefresh: vi.fn() }));
const git = vi.hoisted(() => ({ headSha: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
  markConsolidated: registry.markConsolidated,
}));
vi.mock("@/lib/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git")>()),
  systemGit: git,
}));
vi.mock("@/lib/wiki/coverage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/coverage")>()),
  buildCoverageGraph: coverage.buildCoverageGraph,
  buildCoverageReport: coverage.buildCoverageReport,
}));
vi.mock("@/lib/wiki/refresh-areas", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/refresh-areas")>()),
  buildAreaRefreshPlan: refresh.buildAreaRefreshPlan,
}));
vi.mock("@/lib/wiki/refresh-areas-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/refresh-areas-service")>()),
  areaRefreshToken: refresh.areaRefreshToken,
}));
vi.mock("@/lib/wiki/refresh-areas-apply", () => ({
  applyAreaRefresh: apply.applyAreaRefresh,
}));

const { buildRoutingMap } = await import("@/lib/wiki/routing-map");
const { POST } = await import("./route");

describe("refresh-areas-apply coverage reuse", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const project = {
      path: root,
      name: "Refresh test",
      addedAt: "2026-01-01T00:00:00.000Z",
      lastConsolidatedPageCount: 0,
    };
    registry.getCurrentProject.mockResolvedValue(project);
    registry.markConsolidated.mockResolvedValue({
      ...project,
      lastConsolidatedPageCount: 1,
      lastConsolidatedAt: "2026-01-01T00:00:00.000Z",
    });
    git.headSha.mockResolvedValue("HEAD");

    const before = buildRoutingMap([]);
    const after = buildRoutingMap([
      {
        id: "AREA",
        slug: "auth",
        title: "Auth",
        type: "overview",
        parent: null,
        provenance: null,
        referencePaths: ["src/a.ts"],
      },
    ]);
    coverage.buildCoverageGraph.mockResolvedValue({
      report: {
        totals: { files: 1, documented: 0, mapped: 0, unmapped: 1 },
        areas: [],
        files: [
          { path: "src/a.ts", tier: "unmapped", documentedBy: [], area: null },
        ],
        gaps: [{ path: "src/a.ts", tier: "unmapped", degree: 0, area: null }],
      },
      edges: [],
      map: before,
    });
    refresh.buildAreaRefreshPlan.mockReturnValue({
      beforeUnmapped: 1,
      strategy: "assign",
      assignments: [],
      newAreas: [],
      token: "proposal-token",
    });
    refresh.areaRefreshToken.mockReturnValue("proposal-token");
    apply.applyAreaRefresh.mockResolvedValue({
      map: after,
      assigned: 1,
      created: 0,
      refreshed: 1,
      dissolved: 0,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("uses one validated graph and the apply-returned map for post-coverage", async () => {
    const response = await POST(
      new Request("http://localhost/api/consolidate", {
        method: "POST",
        body: JSON.stringify({
          op: "refresh-areas-apply",
          strategy: "assign",
          token: "proposal-token",
          names: [{ key: "auth", title: "Auth", purpose: "Authentication", files: ["src/a.ts"] }],
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { beforeUnmapped: number; afterUnmapped: number; coverage: { mapped: number } };
    };
    expect(body.result).toMatchObject({ beforeUnmapped: 1, afterUnmapped: 0 });
    expect(body.result.coverage.mapped).toBe(1);
    expect(coverage.buildCoverageGraph).toHaveBeenCalledTimes(1);
    expect(coverage.buildCoverageReport).not.toHaveBeenCalled();
    expect(apply.applyAreaRefresh).toHaveBeenCalledTimes(1);
    expect(registry.markConsolidated).toHaveBeenCalledWith(root, 1);
  });
});
