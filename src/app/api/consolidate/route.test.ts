import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

const target = vi.hoisted(() => ({ requireProjectTarget: vi.fn() }));
const registry = vi.hoisted(() => ({ getCurrentProject: vi.fn() }));
const markers = vi.hoisted(() => new Map<string, { pageCount: number; at: string }>());

vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: target.requireProjectTarget,
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
}));

vi.mock("@/lib/wiki/consolidation/consolidation-marker", () => ({
  readConsolidationMarker: async (path: string) => markers.get(path) ?? null,
  markConsolidated: vi.fn(),
}));

const { GET } = await import("./route");
const { writeRoutingMap } = await import("@/lib/wiki/store/routing-map");
const { routingMapPath } = await import("@/lib/wiki/store/layout");

const page = (id: string, title: string) =>
  [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "type: module",
    "generated_at_sha: abc1234",
    "references: []",
    "---",
    "",
    `${title} body.`,
    "",
  ].join("\n");

let root: string;
let wikiDir: string;
let otherRoot: string;
let otherWikiDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  markers.clear();
  root = await scratchDir("codewiki-consolidate-");
  wikiDir = join(root, ".codewiki");
  otherRoot = await scratchDir("codewiki-consolidate-other-");
  otherWikiDir = join(otherRoot, ".codewiki");
  target.requireProjectTarget.mockResolvedValue({
    cwd: root,
    wikiDir,
    project: { path: root, name: "A", addedAt: "2026-01-01T00:00:00.000Z" },
  });
  registry.getCurrentProject.mockResolvedValue(null);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(otherRoot, { recursive: true, force: true });
});

describe("GET /api/consolidate", () => {
  it("does not materialise a wiki directory in a repo that has none", async () => {
    // A registered-but-never-generated project: the accumulation status used to
    // be computed through the load-or-build routing map, whose rebuild branch
    // mkdirs `.codewiki/` and writes index.json — a filesystem side effect from
    // a safe method, in the user's source tree.
    const res = await GET(new Request("http://localhost/"));

    expect(res.status).toBe(200);
    expect(existsSync(wikiDir)).toBe(false);
  });

  it("still answers with a status and a proposal over the empty corpus", async () => {
    const res = await GET(new Request("http://localhost/"));
    const body = (await res.json()) as { status: unknown; proposal: unknown };

    expect(body.status).toMatchObject({ currentCount: 0, baseline: null });
    expect(body.proposal).toMatchObject({ merges: [], reparents: [] });
  });

  it("keeps content and project metadata on the resolved target after a switch", async () => {
    await mkdir(wikiDir, { recursive: true });
    await mkdir(otherWikiDir, { recursive: true });
    await writeFile(join(wikiDir, "project-a.mdx"), page("PAGE_A", "Project A"));
    await writeFile(join(otherWikiDir, "project-b.mdx"), page("PAGE_B", "Project B"));
    await writeFile(join(otherWikiDir, "project-b-two.mdx"), page("PAGE_B2", "Project B two"));

    const projectA = {
      path: root,
      name: "A",
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const projectB = {
      path: otherRoot,
      name: "B",
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    markers.set(root, { pageCount: 7, at: "2026-01-01T00:00:00.000Z" });
    markers.set(otherRoot, { pageCount: 0, at: "2026-01-01T00:00:00.000Z" });
    target.requireProjectTarget.mockImplementation(async () => {
      // Simulate the global switch completing while target resolution yields.
      registry.getCurrentProject.mockResolvedValue(projectB);
      return { cwd: root, wikiDir, project: projectA };
    });

    const res = await GET(new Request("http://localhost/"));
    const body = (await res.json()) as {
      status: { currentCount: number; baseline: number | null };
      proposal: unknown;
    };

    expect(res.status).toBe(200);
    expect(body.status).toMatchObject({ currentCount: 1, baseline: 7 });
    expect(body.proposal).toBeDefined();
    expect(registry.getCurrentProject).not.toHaveBeenCalled();
  });
  it("counts pages a stale persisted map has not seen yet, without rewriting it", async () => {
    // The read path used to serve any persisted index.json merely because the
    // file existed, so a page written after the last rebuild was invisible to
    // the accumulation status. The read-only seam fingerprint-checks the map
    // and rebuilds it in memory instead.
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "one.mdx"), page("PAGE_ONE", "One"));
    await writeRoutingMap(wikiDir);
    const before = await readFile(routingMapPath(wikiDir), "utf8");
    await writeFile(join(wikiDir, "two.mdx"), page("PAGE_TWO", "Two"));

    const body = (await (await GET(new Request("http://localhost/"))).json()) as {
      status: { currentCount: number };
    };

    expect(body.status.currentCount).toBe(2);
    expect(await readFile(routingMapPath(wikiDir), "utf8")).toBe(before);
  });

  it("answers from a current persisted map without rewriting it", async () => {
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "one.mdx"), page("PAGE_ONE", "One"));
    await writeRoutingMap(wikiDir);
    const before = await readFile(routingMapPath(wikiDir), "utf8");

    const body = (await (await GET(new Request("http://localhost/"))).json()) as {
      status: { currentCount: number };
    };

    expect(body.status.currentCount).toBe(1);
    expect(await readFile(routingMapPath(wikiDir), "utf8")).toBe(before);
  });
});
