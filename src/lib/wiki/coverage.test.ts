import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit, type GitPort } from "@/lib/git";
import { buildRoutingMap, type PageInput } from "./routing-map";
import {
  _clearCoverageGraphCache,
  buildCoverageGraph,
  computeCoverage,
} from "./coverage";
import type { ImportEdge } from "./code-graph/imports";
import { WIKI_DIR } from "./read";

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

  it("reads zero documented on a Round-1-only wiki (the ADR-0029 forcing case)", () => {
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
 * The File-universe memo: one repo scan per unit of repo content, shared across
 * a Coverage Map drill-down session — and dropped the instant the content moves.
 */
describe("buildCoverageGraph import-graph memo", () => {
  let dir: string;
  let target: { cwd: string; wikiDir: string };

  const TRACKED = ["src/a.ts", "src/b.ts"];
  const git = (over: Partial<{ headSha: string; dirtyFiles: string[] }> = {}): GitPort =>
    createFakeGit({ headSha: "sha1", dirtyFiles: [], files: TRACKED, ...over });

  /** `src/a.ts` imports `src/b.ts` (or not), so the edge count reads the disk. */
  const writeSource = (importsB: boolean) =>
    writeFile(
      join(dir, "src", "a.ts"),
      importsB ? `import { b } from "./b";\nexport const a = b;\n` : `export const a = 1;\n`,
      "utf8",
    );

  beforeEach(async () => {
    _clearCoverageGraphCache();
    dir = await mkdtemp(join(tmpdir(), "codewiki-coverage-memo-"));
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
    await writeFile(join(dir, "src", "b.ts"), `export const b = 2;\n`, "utf8");
    await writeSource(true);
    target = { cwd: dir, wikiDir: join(dir, WIKI_DIR) };
  });
  afterEach(async () => {
    _clearCoverageGraphCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("reuses the persisted graph after process state resets at unchanged content", async () => {
    expect((await buildCoverageGraph(target, git())).edges).toHaveLength(1);

    // Rewrite the source behind git's back. Git still reports the same HEAD and
    // an empty dirty set, i.e. "nothing changed". Clearing process state proves
    // the persisted cache avoids a new repository walk after a server restart.
    _clearCoverageGraphCache();
    await writeSource(false);
    expect((await buildCoverageGraph(target, git())).edges).toHaveLength(1);
  });

  it("invalidates when HEAD moves", async () => {
    expect((await buildCoverageGraph(target, git())).edges).toHaveLength(1);
    await writeSource(false);
    const after = await buildCoverageGraph(target, git({ headSha: "sha2" }));
    expect(after.edges).toEqual([]);
  });

  it("invalidates when a dirty file's content changes under an unchanged HEAD", async () => {
    // The case a (sha + dirty *paths*) key would miss: same commit, same dirty
    // set, different bytes. The content digest moves the key.
    const dirty = git({ dirtyFiles: ["src/a.ts"] });
    expect((await buildCoverageGraph(target, dirty)).edges).toHaveLength(1);

    await writeSource(false);
    expect((await buildCoverageGraph(target, dirty)).edges).toEqual([]);
  });

  it("never caches when git can't answer", async () => {
    const noGit = createFakeGit({ files: TRACKED }); // headSha/dirtyFiles null
    expect((await buildCoverageGraph(target, noGit)).edges).toHaveLength(1);
    await writeSource(false);
    expect((await buildCoverageGraph(target, noGit)).edges).toEqual([]);
  });

  it("hands each caller its own edge array", async () => {
    const first = await buildCoverageGraph(target, git());
    first.edges.length = 0;
    expect((await buildCoverageGraph(target, git())).edges).toHaveLength(1);
  });
});
