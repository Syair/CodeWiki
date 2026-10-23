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

import { z } from "zod";
import type { ImportEdge, SpecifierExtraction } from "@/lib/wiki/code-graph/imports";
import { importGraphCachePath } from "@/lib/wiki/runtime/layout";
import { versionedArtifact } from "@/lib/wiki/runtime/versioned-artifact";
import { ensureWikiCacheDir } from "@/lib/wiki/runtime/wiki-dir-hygiene";

// v2 added the extraction memo; a v1 artifact fails the literal and is
// discarded — never partially read as a graph without a memo.
const IMPORT_GRAPH_CACHE_VERSION = 2;

const ImportGraphCacheSchema = z.object({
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

function cache(wikiDir: string) {
  return versionedArtifact({
    path: importGraphCachePath(wikiDir),
    version: IMPORT_GRAPH_CACHE_VERSION,
    schema: ImportGraphCacheSchema,
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readImportGraphArtifact(
  wikiDir: string,
): Promise<ImportGraphArtifact | null> {
  const entry = await cache(wikiDir).read();
  if (!entry) return null;
  return {
    repositoryKey: entry.repositoryKey,
    nodes: entry.nodes,
    edges: entry.edges,
    // A Map, not the raw record: memo lookups are keyed by repo paths, and a
    // path like `__proto__` must stay data, not prototype.
    extraction: new Map(Object.entries(entry.extraction)),
  };
}

export async function writeImportGraphArtifact(
  wikiDir: string,
  artifact: ImportGraphArtifact,
): Promise<void> {
  await cache(wikiDir).write({
    repositoryKey: artifact.repositoryKey,
    nodes: [...artifact.nodes],
    edges: [...artifact.edges],
    extraction: Object.fromEntries(artifact.extraction),
  });
}
