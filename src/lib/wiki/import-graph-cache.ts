/**
 * Persistent import-graph reuse for Coverage and Planning.
 *
 * Repository identity is computed by the caller; this module only validates
 * version and shape. Key matching is the caller's decision, not a read
 * parameter, because the artifact pays twice: a matching `repositoryKey`
 * reuses the whole graph, while a *stale* one still carries the per-file
 * extraction memo — each entry is verified against its own content identity,
 * so one edited file re-parses one file, not the repo. Malformed or
 * old-version files are advisory misses and never block a live rebuild.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { ImportEdge, SpecifierExtraction } from "./code-graph/imports";
import { atomicReplace } from "./atomic-file";
import { importGraphCachePath } from "./layout";

// v2 added the extraction memo; a v1 artifact fails the literal and is
// discarded — never partially read as a graph without a memo.
const IMPORT_GRAPH_CACHE_VERSION = 2;

const ImportGraphCacheSchema = z.object({
  version: z.literal(IMPORT_GRAPH_CACHE_VERSION),
  repositoryKey: z.string(),
  nodes: z.array(z.string()),
  edges: z.array(z.object({
    from: z.string(),
    to: z.string(),
    weight: z.number(),
  })),
  extraction: z.record(
    z.string(),
    z.object({
      identity: z.string(),
      policy: z.string(),
      kind: z.enum(["js", "py"]),
      specifiers: z.array(z.string()),
    }),
  ),
});

export type CachedImportGraph = {
  nodes: readonly string[];
  edges: readonly ImportEdge[];
};

/** The persisted artifact: the finished graph plus the memo that outlives it. */
export type ImportGraphArtifact = CachedImportGraph & {
  repositoryKey: string;
  extraction: ReadonlyMap<string, SpecifierExtraction>;
};

export async function readImportGraphArtifact(
  wikiDir: string,
): Promise<ImportGraphArtifact | null> {
  try {
    const parsed = ImportGraphCacheSchema.safeParse(
      JSON.parse(await readFile(importGraphCachePath(wikiDir), "utf8")),
    );
    if (!parsed.success) return null;
    return {
      repositoryKey: parsed.data.repositoryKey,
      nodes: parsed.data.nodes,
      edges: parsed.data.edges,
      // A Map, not the raw record: memo lookups are keyed by repo paths, and a
      // path like `__proto__` must stay data, not prototype.
      extraction: new Map(Object.entries(parsed.data.extraction)),
    };
  } catch {
    return null;
  }
}

export async function writeImportGraphArtifact(
  wikiDir: string,
  artifact: ImportGraphArtifact,
): Promise<void> {
  const path = importGraphCachePath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: IMPORT_GRAPH_CACHE_VERSION,
      repositoryKey: artifact.repositoryKey,
      nodes: artifact.nodes,
      edges: artifact.edges,
      extraction: Object.fromEntries(artifact.extraction),
    }),
  );
}
