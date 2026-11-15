import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import {
  _clearCoverageGraphSnapshots,
  bridgeCount,
  bridgeGaps,
  buildCoverageGraph,
  createCoverageGraphSnapshot,
  computeCoverage,
  getCoverageGraphSnapshot,
} from "./coverage";
import { readImportGraphArtifact } from "@/lib/wiki/code-graph/import-graph-cache";
import { _clearImportGraphCache } from "@/lib/wiki/code-graph/graph-source";
import { buildImportEdges, type ImportEdge } from "@/lib/code/graph/imports";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

const page = (
  id: string,
  slug: string,
  title: string,
  type: PageInput["type"],
  referencePaths: string[],
): PageInput => ({
  id,
  slug,
  title,
  type,
  parent: null,
  provenance: null,
  referencePaths,
});

const edge = (from: string, to: string): ImportEdge => ({ from, to, weight: 1 });

describe("computeCoverage tiers", () => {
  it("classifies documented / mapped / unmapped by stamped-vs-authored", () => {
    const map = buildRoutingMap([
      // Area overview stamps its whole community — jurisdiction, not coverage.
      page("a1", "auth", "Auth", "overview", [
        "src/auth/login.ts",
        "src/auth/session.ts",
      ]),
      // A flow's authored citation documents.
      page("f1", "login-flow", "Login", "flow", ["src/auth/login.ts"]),
    ]);
    const report = computeCoverage({
      universe: ["src/auth/login.ts", "src/auth/session.ts", "src/new.ts"],
      edges: [],
      map,
    });
    const tiers = Object.fromEntries(report.files.map((f) => [f.path, f.tier]));
    expect(tiers).toEqual({
      "src/auth/login.ts": "documented",
      "src/auth/session.ts": "mapped",
      "src/new.ts": "unmapped",
    });
    expect(report.totals).toEqual({
      files: 3,
      documented: 1,
      mapped: 1,
      unmapped: 1,
    });
  });

  it("reads zero documented on a Round-1-only wiki (the forcing case)", () => {
    const map = buildRoutingMap([
      page("a1", "core", "Core", "overview", ["src/a.ts", "src/b.ts"]),
      page("a2", "ui", "UI", "overview", ["src/c.ts"]),
    ]);
    const report = computeCoverage({
      universe: ["src/a.ts", "src/b.ts", "src/c.ts"],
      edges: [],
      map,
    });
    expect(report.totals.documented).toBe(0);
    expect(report.totals.mapped).toBe(3);
  });

  it("counts a thin Module citation as documented — authored is authored", () => {
    const map = buildRoutingMap([
      page("a1", "core", "Core", "overview", ["src/util.ts"]),
      page("m1", "core-module", "Core module", "module", ["src/util.ts"]),
    ]);
    const report = computeCoverage({
      universe: ["src/util.ts"],
      edges: [],
      map,
    });
    expect(report.files[0].tier).toBe("documented");
    expect(report.files[0].documentedBy.map((p) => p.slug)).toEqual([
      "core-module",
    ]);
  });

  it("ignores references to paths outside the universe (excluded or deleted)", () => {
    const map = buildRoutingMap([
      page("f1", "flow", "Flow", "flow", [
        "src/gone.ts",
        "src/a.test.ts",
        "src/a.ts",
      ]),
    ]);
    const report = computeCoverage({
      universe: ["src/a.ts"],
      edges: [],
      map,
    });
    expect(report.files).toHaveLength(1);
    expect(report.files[0]).toMatchObject({ path: "src/a.ts", tier: "documented" });
  });

  it("uses the same barrel-pruned degree for gaps and map snapshots", () => {
    const map = buildRoutingMap([]);
    const report = computeCoverage({
      universe: ["src/index.ts", "src/real.ts"],
      edges: [edge("src/index.ts", "src/real.ts")],
      map,
    });
    expect(report.gaps).toEqual([
      { path: "src/index.ts", tier: "unmapped", degree: 0, betweenness: 0, bridge: false, area: null },
      { path: "src/real.ts", tier: "unmapped", degree: 0, betweenness: 0, bridge: false, area: null },
    ]);
  });
});

describe("Coverage graph snapshots", () => {
  const target = { cwd: "/repo", wikiDir: "/repo/.codewiki" };
  const graph = (): import("./coverage").CoverageGraph => {
    const map = buildRoutingMap([]);
    const edges = [edge("src/a.ts", "src/b.ts")];
    const report = computeCoverage({ universe: ["src/a.ts", "src/b.ts"], edges, map });
    return { report, edges, map };
  };

  beforeEach(() => {
    _clearCoverageGraphSnapshots();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => {
    _clearCoverageGraphSnapshots();
    vi.useRealTimers();
  });

  it("serves the exact snapshot by its handle, and only to the target it was made for", () => {
    const original = graph();
    const token = createCoverageGraphSnapshot(original, target);
    expect(getCoverageGraphSnapshot(token, target)).toBe(original);
    // A different target cannot use another project's handle.
    expect(getCoverageGraphSnapshot(token, { ...target, cwd: "/other" })).toBeNull();
  });

  it("expires handles, refreshes recency, and bounds the LRU", () => {
    const first = createCoverageGraphSnapshot(graph(), target);
    const handles = [first];
    for (let index = 0; index < 7; index++) handles.push(createCoverageGraphSnapshot(graph(), target));
    // Touch the oldest entry so the next insertion evicts the second-oldest,
    // proving reads refresh recency rather than merely validating existence.
    expect(getCoverageGraphSnapshot(first, target)).not.toBeNull();
    // The oldest untouched entry is evicted once the ninth session arrives.
    const replacement = createCoverageGraphSnapshot(graph(), target);
    expect(getCoverageGraphSnapshot(handles[1], target)).toBeNull();
    expect(getCoverageGraphSnapshot(first, target)).not.toBeNull();
    expect(getCoverageGraphSnapshot(replacement, target)).not.toBeNull();
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    expect(getCoverageGraphSnapshot(replacement, target)).toBeNull();
  });
});

describe("computeCoverage areas", () => {
  it("attributes a doubly-claimed file to the first overview in map order, everywhere", () => {
    const map = buildRoutingMap([
      page("a2", "b-area", "B area", "overview", ["src/shared.ts", "src/b.ts"]),
      page("a1", "a-area", "A area", "overview", ["src/shared.ts"]),
    ]);
    const report = computeCoverage({
      universe: ["src/shared.ts", "src/b.ts"],
      edges: [],
      map,
    });
    // Map pages are slug-sorted: "a-area" wins the claim on shared.ts.
    const shared = report.files.find((f) => f.path === "src/shared.ts");
    expect(shared?.area?.slug).toBe("a-area");
    const rollup = Object.fromEntries(
      report.areas.map((a) => [a.overview.slug, a.total]),
    );
    expect(rollup).toEqual({ "a-area": 1, "b-area": 1 });
    // Rollups reconcile with the headline totals.
    const summed = report.areas.reduce((n, a) => n + a.total, 0);
    expect(summed).toBe(report.totals.documented + report.totals.mapped);
  });

  it("omits overviews that claim no universe files", () => {
    const map = buildRoutingMap([
      page("a1", "root", "Overview", "overview", []),
      page("a2", "core", "Core", "overview", ["src/a.ts"]),
    ]);
    const report = computeCoverage({ universe: ["src/a.ts"], edges: [], map });
    expect(report.areas.map((a) => a.overview.slug)).toEqual(["core"]);
  });
});

describe("computeCoverage gap list", () => {
  it("uses modern TypeScript import edges when ranking Coverage gaps", async () => {
    const sources: Record<string, string> = {
      "src/entry.ts": `import "./service";`,
      "src/service.mts": "export const service = true;",
    };
    const graph = await buildImportEdges(Object.keys(sources), async (path) => sources[path]);
    const map = buildRoutingMap([
      page("a1", "core", "Core", "overview", ["src/service.mts"]),
    ]);

    const report = computeCoverage({
      universe: graph.nodes,
      edges: graph.edges,
      map,
    });
    expect(report.gaps.find((gap) => gap.path === "src/service.mts")).toMatchObject({
      tier: "mapped",
      degree: 1,
    });
  });

  it("carries Python relative and absolute package edges into gap areas", async () => {
    const sources: Record<string, string> = {
      "backend/app/api/routes/reports.py": [
        "from . import sibling",
        "from .. import deps",
        "import app.core.settings",
      ].join("\n"),
      // routes/ is intentionally a namespace package (no __init__.py).
      "backend/app/api/routes/sibling.py": "",
      "backend/app/api/deps.py": "",
      "backend/app/core/settings.py": "",
    };
    const graph = await buildImportEdges(Object.keys(sources), async (path) => sources[path]);
    const map = buildRoutingMap([
      page("a1", "api", "API", "overview", [
        "backend/app/api/deps.py",
        "backend/app/core/settings.py",
      ]),
    ]);

    const report = computeCoverage({
      universe: graph.nodes,
      edges: graph.edges,
      map,
    });
    expect(report.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "backend/app/api/deps.py",
          tier: "mapped",
          degree: 1,
          area: expect.objectContaining({ slug: "api" }),
        }),
        expect.objectContaining({
          path: "backend/app/core/settings.py",
          tier: "mapped",
          degree: 1,
          area: expect.objectContaining({ slug: "api" }),
        }),
      ]),
    );
    expect(
      report.files.find((file) => file.path === "backend/app/api/routes/sibling.py")?.tier,
    ).toBe("unmapped");
  });

  it("ranks gaps by degree, load-bearing first, path-tiebroken; documented files excluded", () => {
    const map = buildRoutingMap([
      page("a1", "core", "Core", "overview", ["src/hub.ts", "src/leaf.ts"]),
      page("f1", "flow", "Flow", "flow", ["src/covered.ts"]),
    ]);
    const report = computeCoverage({
      universe: ["src/hub.ts", "src/leaf.ts", "src/lone.ts", "src/covered.ts"],
      edges: [
        edge("src/leaf.ts", "src/hub.ts"),
        edge("src/covered.ts", "src/hub.ts"),
        edge("src/hub.ts", "src/lone.ts"),
      ],
      map,
    });
    expect(report.gaps.map((g) => g.path)).toEqual([
      "src/hub.ts", // degree 3
      "src/leaf.ts", // degree 1
      "src/lone.ts", // degree 1, path-tiebroken after leaf
    ]);
    expect(report.gaps[0]).toMatchObject({
      tier: "mapped",
      degree: 3,
      area: expect.objectContaining({ slug: "core" }),
    });
    expect(report.gaps[2]).toMatchObject({ tier: "unmapped", area: null });
  });

  it("marks bridge gaps without moving them out of degree order", () => {
    // Two dense regions joined only through a low-degree seam; l1 is documented.
    const left = ["src/l1.ts", "src/l2.ts", "src/l3.ts", "src/l4.ts", "src/l5.ts"];
    const right = ["src/r1.ts", "src/r2.ts", "src/r3.ts", "src/r4.ts", "src/r5.ts"];
    const clique = (files: string[]) =>
      files.flatMap((a, i) => files.slice(i + 1).map((b) => edge(a, b)));
    const map = buildRoutingMap([page("f1", "flow", "Flow", "flow", ["src/l1.ts"])]);
    const report = computeCoverage({
      universe: [...left, ...right, "src/seam.ts"],
      edges: [
        ...clique(left),
        ...clique(right),
        edge("src/l1.ts", "src/seam.ts"),
        edge("src/r1.ts", "src/seam.ts"),
      ],
      map,
    });

    const seam = report.gaps.find((g) => g.path === "src/seam.ts");
    expect(seam).toMatchObject({ degree: 2, bridge: true });
    expect(seam!.betweenness).toBeGreaterThan(0);
    // Degree order is untouched: the degree-2 seam is the last row.
    expect(report.gaps.at(-1)?.path).toBe("src/seam.ts");
    // Interior clique members lie on no shortest path between others.
    expect(report.gaps.find((g) => g.path === "src/l2.ts")).toMatchObject({
      betweenness: 0,
      bridge: false,
    });
    // bridgeGaps surfaces the seam first; the documented attachment point is not a gap.
    expect(bridgeGaps(report).map((g) => g.path)).toEqual(["src/seam.ts", "src/r1.ts"]);
  });

  it("flags the top 5% of the universe as bridges, never fewer than 10", () => {
    expect(bridgeCount(3)).toBe(10);
    expect(bridgeCount(200)).toBe(10);
    expect(bridgeCount(502)).toBe(26);
  });

  it("gives barrel files degree 0 instead of letting them top the list", () => {
    const map = buildRoutingMap([]);
    const report = computeCoverage({
      universe: ["src/index.ts", "src/real.ts", "src/other.ts"],
      edges: [
        // Barrel edges are dropped from ranking entirely...
        edge("src/index.ts", "src/real.ts"),
        // ...so only this edge counts toward degree.
        edge("src/other.ts", "src/real.ts"),
      ],
      map,
    });
    const byPath = Object.fromEntries(report.gaps.map((g) => [g.path, g.degree]));
    expect(byPath["src/index.ts"]).toBe(0);
    expect(byPath["src/real.ts"]).toBe(1);
    expect(report.gaps.at(-1)?.path).toBe("src/index.ts");
  });
});

/**
 * The File-universe memo: one repo scan per unit of *graph input* — the node
 * file list and node contents, never HEAD — shared across a Coverage Map
 * drill-down session and across wiki-only commits, and dropped the instant a
 * node input moves.
 */
describe("buildCoverageGraph import-graph memo", () => {
  let dir: string;
  let target: { cwd: string; wikiDir: string };

  const TRACKED = ["src/a.ts", "src/b.ts"];
  const SHAS: Record<string, string | null> = {
    "src/a.ts": "blob-a1",
    "src/b.ts": "blob-b1",
  };
  const git = (
    over: Partial<{
      headSha: string;
      dirtyFiles: string[];
      fileShas: Record<string, string | null>;
    }> = {},
  ): GitPort =>
    createFakeGit({
      headSha: "sha1",
      dirtyFiles: [],
      files: TRACKED,
      fileShas: SHAS,
      ...over,
    });

  /** `src/a.ts` imports `src/b.ts` (or not), so the edge count reads the disk. */
  const writeSource = (importsB: boolean) =>
    writeFile(
      join(dir, "src", "a.ts"),
      importsB ? `import { b } from "./b";\nexport const a = b;\n` : `export const a = 1;\n`,
      "utf8",
    );

  beforeEach(async () => {
    _clearImportGraphCache();
    dir = await scratchDir("codewiki-coverage-memo-");
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
    await writeFile(join(dir, "src", "b.ts"), `export const b = 2;\n`, "utf8");
    await writeSource(true);
    target = { cwd: dir, wikiDir: join(dir, WIKI_DIR) };
  });
  afterEach(async () => {
    _clearImportGraphCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("reuses the persisted graph after process state resets at unchanged content", async () => {
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);

    // Rewrite the source behind git's back. Git still reports the same HEAD and
    // an empty dirty set, i.e. "nothing changed". Clearing process state proves
    // the persisted cache avoids a new repository walk after a server restart.
    _clearImportGraphCache();
    await writeSource(false);
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);
  });

  it("survives a wiki-only commit: HEAD moves, node blobs don't, the graph is reused", async () => {
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);

    // The dogfooding loop: commit `.codewiki/**`, HEAD rotates, no node
    // changed. Rewrite the source behind git's back and clear process state so
    // a rebuild would betray itself with zero edges.
    _clearImportGraphCache();
    await writeSource(false);
    const after = await buildCoverageGraph(target, { git: git({ headSha: "sha2" }) });
    expect(after.edges).toHaveLength(1);
  });

  it("invalidates when a commit changes a node file's blob", async () => {
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);
    await writeSource(false);
    const after = await buildCoverageGraph(
      target,
      { git: git({ headSha: "sha2", fileShas: { ...SHAS, "src/a.ts": "blob-a2" } }) },
    );
    expect(after.edges).toEqual([]);
  });

  // `git ls-files` reports a file deleted without staging — it is still in the
  // index — so the walk used to list it as a node and let a stale import
  // resolve to it, describing an edge to a file that isn't there.
  it("drops a node deleted from the working tree, and the edges into it", async () => {
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);

    await rm(join(dir, "src", "b.ts"));
    const deleted = git({ fileShas: { ...SHAS, "src/b.ts": null } });
    const after = await buildCoverageGraph(target, { git: deleted });

    const universe = after.report.files.map((f) => f.path);
    expect(universe).not.toContain("src/b.ts");
    expect(universe).toContain("src/a.ts");
    expect(after.edges).toEqual([]);
  });

  it("invalidates when a divergent file's content changes under an unchanged HEAD", async () => {
    // The case a (sha + dirty *paths*) key would miss: same commit, same
    // divergent set, different bytes. The working-tree digest moves the key.
    const dirty = git({
      dirtyFiles: ["src/a.ts"],
      fileShas: { ...SHAS, "src/a.ts": null },
    });
    expect((await buildCoverageGraph(target, { git: dirty })).edges).toHaveLength(1);

    await writeSource(false);
    expect((await buildCoverageGraph(target, { git: dirty })).edges).toEqual([]);
  });

  it("never caches when git can't answer", async () => {
    const noGit = createFakeGit({ files: TRACKED }); // headSha/dirtyFiles null
    expect((await buildCoverageGraph(target, { git: noGit })).edges).toHaveLength(1);
    await writeSource(false);
    expect((await buildCoverageGraph(target, { git: noGit })).edges).toEqual([]);
  });

  it("hands each caller its own edge array", async () => {
    const first = await buildCoverageGraph(target, { git: git() });
    first.edges.length = 0;
    expect((await buildCoverageGraph(target, { git: git() })).edges).toHaveLength(1);
  });

  // A file edited between the pre-build snapshot and the build's read of it
  // yields a graph that `key` does not describe. Storing it anyway is not
  // self-correcting: the moment the repo returns to the pre-build state the
  // key matches again and the wrong graph is served, with no rebuild to fix
  // it. So nothing is stored — neither the artifact nor the process cache.
  it("stores nothing when a node file's identity moved during the build", async () => {
    const base = git();
    let calls = 0;
    const racing: GitPort = {
      ...base,
      async listFilesWithShas(c) {
        calls += 1;
        if (calls < 2) return base.listFilesWithShas(c);
        return new Map<string, string | null>([
          ["src/a.ts", "blob-a2"], // moved mid-build
          ["src/b.ts", "blob-b1"],
        ]);
      },
    };

    // The current request is still served, exactly as an uncached build would.
    expect((await buildCoverageGraph(target, { git: racing })).edges).toHaveLength(1);
    expect(await readImportGraphArtifact(target.wikiDir)).toBeNull();

    // And the process cache did not retain it under the pre-build key: with
    // the source now import-free, a steady-state git must rebuild, not replay.
    await writeSource(false);
    expect((await buildCoverageGraph(target, { git: git() })).edges).toEqual([]);
  });

  it("skips persisting entirely when the post-build snapshot is unavailable", async () => {
    const base = git();
    let calls = 0;
    const flaky: GitPort = {
      ...base,
      async listFilesWithShas(c) {
        calls += 1;
        return calls < 2 ? base.listFilesWithShas(c) : null;
      },
    };

    // The graph itself is still served (uncached behavior)...
    expect((await buildCoverageGraph(target, { git: flaky })).edges).toHaveLength(1);
    // ...but nothing unvouchable is written.
    expect(await readImportGraphArtifact(target.wikiDir)).toBeNull();
  });
});
