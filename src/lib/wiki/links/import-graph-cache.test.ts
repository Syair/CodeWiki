import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { cacheGitignorePath, importGraphCachePath } from "@/lib/wiki/runtime/layout";
import {
  readImportGraphArtifact,
  writeImportGraphArtifact,
} from "./import-graph-cache";
import { CACHE_DIR_GITIGNORE } from "@/lib/wiki/runtime/wiki-dir-hygiene";
import { scratchDir } from "@/test/scratch-dir";

describe("import graph cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await scratchDir("import-graph-cache-");
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("round-trips the graph together with its extraction memo", async () => {
    const artifact = {
      repositoryKey: "repo-a",
      nodes: ["src/a.ts", "src/b.ts"],
      edges: [{ from: "src/a.ts", to: "src/b.ts", weight: 1 }],
      extraction: new Map([
        [
          "src/a.ts",
          {
            identity: "blob:aaa",
            policy: "1",
            kind: "js" as const,
            specifiers: ["./b"],
          },
        ],
        [
          "src/b.ts",
          {
            identity: "sha256:bbb",
            policy: "1",
            kind: "js" as const,
            specifiers: [],
          },
        ],
      ]),
    };
    await writeImportGraphArtifact(wikiDir, artifact);

    await expect(readImportGraphArtifact(wikiDir)).resolves.toEqual(artifact);
  });

  it("discards an old-version artifact instead of misreading it", async () => {
    // The v1 shape: whole graph only, no extraction memo. A schema bump must
    // read as a miss, never as a graph whose memo is silently absent.
    const path = importGraphCachePath(wikiDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        repositoryKey: "repo-a",
        nodes: ["src/a.ts"],
        edges: [],
      }),
      "utf8",
    );

    await expect(readImportGraphArtifact(wikiDir)).resolves.toBeNull();
  });

  it("discards memo entries that predate the per-entry policy stamp", async () => {
    // A current-version artifact whose entries lack `policy` (the shape an
    // interim build wrote) must read as a miss, not as reusable extraction.
    const path = importGraphCachePath(wikiDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        version: 2,
        repositoryKey: "repo-a",
        nodes: ["src/a.ts"],
        edges: [],
        extraction: {
          "src/a.ts": { identity: "blob:aaa", kind: "js", specifiers: [] },
        },
      }),
      "utf8",
    );

    await expect(readImportGraphArtifact(wikiDir)).resolves.toBeNull();
  });

  it("treats a malformed file as an advisory miss", async () => {
    const path = importGraphCachePath(wikiDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "not json", "utf8");

    await expect(readImportGraphArtifact(wikiDir)).resolves.toBeNull();
  });

  it("misses when no artifact exists", async () => {
    await expect(readImportGraphArtifact(wikiDir)).resolves.toBeNull();
  });

  it("writes into a .cache/ that ignores itself", async () => {
    // A graph read persists this snapshot, and the wiki dir may have no
    // hygiene block yet (ADR-0023 amendment).
    await writeImportGraphArtifact(wikiDir, {
      repositoryKey: "repo-a",
      nodes: [],
      edges: [],
      extraction: new Map(),
    });

    expect(await readFile(cacheGitignorePath(wikiDir), "utf8")).toBe(CACHE_DIR_GITIGNORE);
  });
});
