/**
 * Persistent reuse of fresh-wiki bootstrap proposals.
 *
 * The cache is valid only while three inputs remain byte-identical:
 * repository contents, the Survey consumed by Area naming, and the committed
 * clusters artifact produced by the bootstrap. The version is the manual
 * invalidation point for partition/naming contract changes.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { atomicReplace } from "./atomic-file";
import { bootstrapCachePath, clustersPath } from "./layout";
import {
  BootstrapProposedPageSchema,
  type BootstrapProposedPage,
} from "./outline-schema";

const BOOTSTRAP_CACHE_VERSION = 2;

const BootstrapCacheSchema = z.object({
  version: z.literal(BOOTSTRAP_CACHE_VERSION),
  repositoryKey: z.string(),
  surveyHash: z.string(),
  clustersHash: z.string(),
  pages: z.array(BootstrapProposedPageSchema),
});

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function readCachedBootstrap(input: {
  wikiDir: string;
  repositoryKey: string;
  survey: string;
}): Promise<BootstrapProposedPage[] | null> {
  try {
    const parsed = BootstrapCacheSchema.safeParse(
      JSON.parse(await readFile(bootstrapCachePath(input.wikiDir), "utf8")),
    );
    if (
      !parsed.success ||
      parsed.data.repositoryKey !== input.repositoryKey ||
      parsed.data.surveyHash !== hash(input.survey)
    ) {
      return null;
    }
    const clusters = await readFile(clustersPath(input.wikiDir), "utf8");
    if (hash(clusters) !== parsed.data.clustersHash) return null;
    return parsed.data.pages;
  } catch {
    return null;
  }
}

export async function writeBootstrapCache(input: {
  wikiDir: string;
  repositoryKey: string;
  survey: string;
  pages: readonly BootstrapProposedPage[];
}): Promise<void> {
  const clusters = await readFile(clustersPath(input.wikiDir), "utf8");
  const path = bootstrapCachePath(input.wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: BOOTSTRAP_CACHE_VERSION,
      repositoryKey: input.repositoryKey,
      surveyHash: hash(input.survey),
      clustersHash: hash(clusters),
      pages: input.pages,
    }),
  );
}
