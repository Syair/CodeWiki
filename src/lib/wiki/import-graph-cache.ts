/**
 * Persistent import-graph reuse for Coverage and Planning.
 *
 * Repository identity is computed by the caller. This module only validates
 * that the stored graph belongs to that identity; malformed or stale files are
 * advisory misses and never block a live rebuild.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { ImportEdge } from "./code-graph/imports";
import { atomicReplace } from "./atomic-file";
import { importGraphCachePath } from "./layout";

const IMPORT_GRAPH_CACHE_VERSION = 1;

const ImportGraphCacheSchema = z.object({
  version: z.literal(IMPORT_GRAPH_CACHE_VERSION),
  repositoryKey: z.string(),
  nodes: z.array(z.string()),
  edges: z.array(z.object({
    from: z.string(),
    to: z.string(),
    weight: z.number(),
  })),
});

export type CachedImportGraph = {
  nodes: readonly string[];
  edges: readonly ImportEdge[];
};

export async function readCachedImportGraph(
  wikiDir: string,
  repositoryKey: string,
): Promise<CachedImportGraph | null> {
  try {
    const parsed = ImportGraphCacheSchema.safeParse(
      JSON.parse(await readFile(importGraphCachePath(wikiDir), "utf8")),
    );
    if (!parsed.success || parsed.data.repositoryKey !== repositoryKey) return null;
    return { nodes: parsed.data.nodes, edges: parsed.data.edges };
  } catch {
    return null;
  }
}

export async function writeImportGraphCache(
  wikiDir: string,
  repositoryKey: string,
  graph: CachedImportGraph,
): Promise<void> {
  const path = importGraphCachePath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: IMPORT_GRAPH_CACHE_VERSION,
      repositoryKey,
      nodes: graph.nodes,
      edges: graph.edges,
    }),
  );
}
