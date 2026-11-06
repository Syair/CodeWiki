import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { buildCoverageGraph } from "@/lib/wiki/coverage/coverage";
import { readImportGraphArtifact } from "./import-graph-cache";
import { buildPlanningEdgeIndex } from "@/lib/wiki/planning/planning-slices";
import { buildAreaRefreshPlan } from "@/lib/wiki/consolidation/refresh-areas";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { buildCodeGraphAreas } from "@/lib/wiki/planning/area-clusters";
import { scratchDir } from "@/test/scratch-dir";
import {
  _clearImportGraphCache,
  effectiveModuleResolution,
  loadImportGraph,
  moduleResolutionKey,
} from "./graph-source";

/**
 * COD-197 — one acquisition Module, so a repository whose imports go through
 * `compilerOptions.paths` is the *same* graph everywhere. The fixture leans on
 * exactly that: `src/entry.ts` reaches `src/helper.ts` only through the `~/*`
 * alias, so a consumer that skips tsconfig resolution sees zero edges and
 * betrays itself immediately.
 */

const TRACKED = ["src/entry.ts", "src/helper.ts", "tsconfig.json"];
const SHAS: Record<string, string | null> = {
  "src/entry.ts": "blob-entry",
  "src/helper.ts": "blob-helper",
  "tsconfig.json": "blob-tsconfig",
};

const ALIAS_EDGE = { from: "src/entry.ts", to: "src/helper.ts", weight: 1 };

describe("canonical import graph acquisition", () => {
  let dir: string;
  let target: { cwd: string; wikiDir: string };

  const git = (over: Parameters<typeof createFakeGit>[0] = {}): GitPort =>
    createFakeGit({
      headSha: "sha1",
      dirtyFiles: [],
      files: TRACKED,
      fileShas: SHAS,
      ...over,
    });

  const writeTsconfig = (paths: Record<string, string[]>) =>
    writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths } }),
      "utf8",
    );

  beforeEach(async () => {
    _clearImportGraphCache();
    dir = await scratchDir("codewiki-graph-source-");
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
    await writeFile(
      join(dir, "src", "entry.ts"),
      `import { helper } from "~/helper";\nexport const entry = helper;\n`,
      "utf8",
    );
    await writeFile(join(dir, "src", "helper.ts"), `export const helper = 1;\n`, "utf8");
    await writeTsconfig({ "~/*": ["src/*"] });
    target = { cwd: dir, wikiDir: join(dir, WIKI_DIR) };
  });

  afterEach(async () => {
    _clearImportGraphCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("resolves paths aliases identically in bootstrap and live Coverage", async () => {
    const coverage = await buildCoverageGraph(target, { git: git() });
    expect(coverage.edges).toEqual([ALIAS_EDGE]);

    const bootstrap = await buildCodeGraphAreas({
      cwd: dir,
      wikiDir: target.wikiDir,
      git: git(),
      options: { minClusterSize: 1, maxAreas: 4 },
    });
    // The bootstrap mines the same edges: the alias target carries the fan-in.
    expect(
      bootstrap.godNodes.find((node) => node.file === "src/helper.ts"),
    ).toMatchObject({ inDegree: 1 });
    expect(bootstrap.areas).toHaveLength(1);
    expect([...bootstrap.areas[0].files].sort()).toEqual([
      "src/entry.ts",
      "src/helper.ts",
    ]);
  });

  it("fans an in-flight cold build's progress out to callers that join its cache entry", async () => {
    const sharedGit = git();
    let releaseJoin!: () => void;
    const joinGate = new Promise<void>((resolve) => {
      releaseJoin = resolve;
    });
    const joiningGit: GitPort = {
      ...sharedGit,
      async listFiles(cwd, options) {
        await joinGate;
        return sharedGit.listFiles(cwd, options);
      },
      async listFilesWithShas(cwd) {
        await joinGate;
        return sharedGit.listFilesWithShas(cwd);
      },
    };
    const firstProgress: Array<{ completed: number; total: number }> = [];
    const joinedProgress: Array<{ completed: number; total: number }> = [];

    const joining = loadImportGraph({
      ...target,
      git: joiningGit,
      concurrency: 1,
      onFileProgress: (progress) => joinedProgress.push(progress),
    });
    const first = loadImportGraph({
      ...target,
      git: sharedGit,
      concurrency: 1,
      onFileProgress: (progress) => {
        firstProgress.push(progress);
        if (progress.completed === 0) releaseJoin();
      },
    });

    const [joinedGraph, firstGraph] = await Promise.all([joining, first]);
    expect(joinedGraph).toEqual(firstGraph);
    expect(firstProgress).toEqual([
      { completed: 0, total: 2 },
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
    expect(joinedProgress).toEqual(firstProgress);
  });

  it("resolves bare baseUrl imports identically in bootstrap and live Coverage", async () => {
    await writeFile(
      join(dir, "src", "entry.ts"),
      `import { helper } from "src/helper";\nexport const entry = helper;\n`,
      "utf8",
    );
    await writeFile(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: "." } }), "utf8");

    expect((await buildCoverageGraph(target, { git: git() })).edges).toEqual([ALIAS_EDGE]);
    const bootstrap = await buildCodeGraphAreas({
      cwd: dir,
      wikiDir: target.wikiDir,
      git: git(),
      options: { minClusterSize: 1, maxAreas: 4 },
    });
    expect(
      bootstrap.godNodes.find((node) => node.file === "src/helper.ts"),
    ).toMatchObject({ inDegree: 1 });
  });

  // The invalidation `IMPORT_GRAPH_POLICY_VERSION` cannot express: our policy
  // is unchanged, the target's configuration is not, and not one source byte
  // moved — so only a resolution-aware key rebuilds.
  it("invalidates both cache levels when tsconfig resolution changes under unchanged sources", async () => {
    expect((await buildCoverageGraph(target, { git: git() })).edges).toEqual([ALIAS_EDGE]);
    const warm = await readImportGraphArtifact(target.wikiDir);
    expect(warm?.edges).toEqual([ALIAS_EDGE]);

    // Repoint the alias at a directory that holds nothing. Git still reports
    // the same HEAD and the same node blobs.
    await writeTsconfig({ "~/*": ["vendor/*"] });
    expect((await buildCoverageGraph(target, { git: git() })).edges).toEqual([]);

    // ...and the persisted artifact was rewritten under the new key, so a cold
    // process cannot replay the stale graph either.
    _clearImportGraphCache();
    expect((await buildCoverageGraph(target, { git: git() })).edges).toEqual([]);
    expect((await readImportGraphArtifact(target.wikiDir))?.edges).toEqual([]);
  });

  it("keeps module resolution when the no-Git fallback bypasses caching", async () => {
    // headSha/dirtyFiles/fileShas all null: no honest key, so nothing may be
    // retained — but the alias must still resolve.
    const noGit = createFakeGit({ files: TRACKED });
    const progress: Array<{ completed: number; total: number }> = [];

    expect(
      (
        await loadImportGraph({
          cwd: dir,
          wikiDir: target.wikiDir,
          git: noGit,
          onFileProgress: (event) => progress.push(event),
        })
      ).edges,
    ).toEqual([ALIAS_EDGE]);
    expect(progress).toEqual([
      { completed: 0, total: 2 },
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
    expect(await readImportGraphArtifact(target.wikiDir)).toBeNull();

    // Rebuilt every call: repoint the alias and the very next read moves.
    await writeTsconfig({ "~/*": ["vendor/*"] });
    expect((await loadImportGraph({ cwd: dir, wikiDir: target.wikiDir, git: noGit })).edges).toEqual([]);
  });

  it("hands bootstrap, Coverage, Planning slices, and Refresh Areas the same edges", async () => {
    const bootstrap = await buildCodeGraphAreas({
      cwd: dir,
      wikiDir: target.wikiDir,
      git: git(),
      options: { minClusterSize: 1, maxAreas: 4 },
    });
    const coverage = await buildCoverageGraph(target, { git: git() });

    // Coverage — the live report's own graph.
    expect(coverage.edges).toEqual([ALIAS_EDGE]);

    // Bootstrap — the partition drawn on those same edges.
    expect(bootstrap.areas.map((area) => [...area.files].sort())).toEqual([
      ["src/entry.ts", "src/helper.ts"],
    ]);

    // Planning slices — the edge index every slice builder reads.
    const index = buildPlanningEdgeIndex(coverage.edges);
    expect([...(index.out.get("src/entry.ts") ?? [])]).toEqual(["src/helper.ts"]);

    // Refresh Areas — the re-partition of the live universe.
    const plan = buildAreaRefreshPlan(coverage, "recluster", {
      minClusterSize: 1,
      maxAreas: 4,
    });
    expect(plan.newAreas.map((area) => [...area.files].sort())).toEqual([
      ["src/entry.ts", "src/helper.ts"],
    ]);
  });
});

describe("effectiveModuleResolution", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await scratchDir("codewiki-resolution-");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lets explicit caller overrides win over the target's config", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "~/*": ["src/*"] } } }),
      "utf8",
    );
    expect(await effectiveModuleResolution(dir)).toEqual({
      baseUrl: "",
      paths: { "~/*": ["src/*"] },
    });
    expect(await effectiveModuleResolution(dir, { paths: { "#/*": ["lib/*"] } })).toEqual({
      baseUrl: "",
      paths: { "#/*": ["lib/*"] },
    });
  });

  it("folds to a key that ignores merge order but not content", () => {
    expect(
      moduleResolutionKey({ paths: { b: ["x"], a: ["y"] }, alias: { "@": "src" } }),
    ).toBe(moduleResolutionKey({ alias: { "@": "src" }, paths: { a: ["y"], b: ["x"] } }));
    expect(moduleResolutionKey({ baseUrl: "src" })).not.toBe(
      moduleResolutionKey({ baseUrl: "lib" }),
    );
    expect(moduleResolutionKey({})).not.toBe(moduleResolutionKey({ paths: { a: ["y"] } }));
  });
});
