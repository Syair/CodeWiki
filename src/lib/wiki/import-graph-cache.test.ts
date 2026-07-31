import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCachedImportGraph, writeImportGraphCache } from "./import-graph-cache";

describe("import graph cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "import-graph-cache-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("reuses only the graph bound to the current repository identity", async () => {
    const graph = {
      nodes: ["src/a.ts", "src/b.ts"],
      edges: [{ from: "src/a.ts", to: "src/b.ts", weight: 1 }],
    };
    await writeImportGraphCache(wikiDir, "repo-a", graph);

    await expect(readCachedImportGraph(wikiDir, "repo-a")).resolves.toEqual(graph);
    await expect(readCachedImportGraph(wikiDir, "repo-b")).resolves.toBeNull();
  });
});
