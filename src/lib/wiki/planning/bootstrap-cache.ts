/**
 * Persistent reuse of fresh-wiki bootstrap proposals.
 *
 * The cache is valid only while three inputs remain byte-identical:
 * repository contents, the Survey consumed by Area naming, and the committed
 * clusters artifact produced by the bootstrap. The version is the manual
 * invalidation point for partition/naming contract changes.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { sha256Hex } from "@/lib/util/hash";
import { bootstrapCachePath, clustersPath } from "@/lib/wiki/runtime/layout";
import {
  BootstrapProposedPageSchema,
  type BootstrapProposedPage,
} from "./outline-schema";
import { versionedArtifact } from "@/lib/wiki/runtime/versioned-artifact";
import { ensureWikiCacheDir } from "@/lib/wiki/runtime/wiki-dir-hygiene";

const BOOTSTRAP_CACHE_VERSION = 2;

const BootstrapCacheSchema = z.object({
  repositoryKey: z.string(),
  surveyHash: z.string(),
  clustersHash: z.string(),
  pages: z.array(BootstrapProposedPageSchema),
});

function cache(wikiDir: string) {
  return versionedArtifact({
    path: bootstrapCachePath(wikiDir),
    version: BOOTSTRAP_CACHE_VERSION,
    schema: BootstrapCacheSchema,
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readCachedBootstrap(input: {
  wikiDir: string;
  repositoryKey: string;
  survey: string;
}): Promise<BootstrapProposedPage[] | null> {
  const entry = await cache(input.wikiDir).read(async (value) => {
    if (
      value.repositoryKey !== input.repositoryKey ||
      value.surveyHash !== sha256Hex(input.survey)
    ) {
      return false;
    }
    // The clusters artifact is the third input; a missing one is a miss, not
    // an error — the bootstrap simply re-partitions.
    return sha256Hex(await readFile(clustersPath(input.wikiDir), "utf8")) === value.clustersHash;
  });
  return entry?.pages ?? null;
}

export async function writeBootstrapCache(input: {
  wikiDir: string;
  repositoryKey: string;
  survey: string;
  pages: readonly BootstrapProposedPage[];
}): Promise<void> {
  const clusters = await readFile(clustersPath(input.wikiDir), "utf8");
  await cache(input.wikiDir).write({
    repositoryKey: input.repositoryKey,
    surveyHash: sha256Hex(input.survey),
    clustersHash: sha256Hex(clusters),
    pages: [...input.pages],
  });
}
