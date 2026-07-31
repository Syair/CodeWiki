/**
 * Persistent reuse of Discovery page proposals.
 *
 * A normal Planning restart may reuse the exact proposal set that the Outline
 * Agent produced for the same source snapshot, Survey, and wiki prompt context.
 * Explicit Re-propose bypasses this cache at the orchestrator.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { PageSummary } from "./read";
import { atomicReplace } from "./atomic-file";
import { discoveryCachePath } from "./layout";
import { ProposedPageSchema, type ProposedPage } from "./outline-schema";

const DISCOVERY_CACHE_VERSION = 1;

const DiscoveryCacheSchema = z.object({
  version: z.literal(DISCOVERY_CACHE_VERSION),
  repositoryKey: z.string(),
  surveyHash: z.string(),
  contextHash: z.string(),
  pages: z.array(ProposedPageSchema),
});

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function contextHash(input: {
  existingPages: readonly PageSummary[];
  planningBrief?: string;
}): string {
  return hash(JSON.stringify({
    existingPages: input.existingPages,
    planningBrief: input.planningBrief ?? null,
  }));
}

export type DiscoveryCacheIdentity = {
  repositoryKey: string;
  survey: string;
  existingPages: readonly PageSummary[];
  planningBrief?: string;
};

export async function readCachedDiscovery(
  wikiDir: string,
  identity: DiscoveryCacheIdentity,
): Promise<ProposedPage[] | null> {
  try {
    const parsed = DiscoveryCacheSchema.safeParse(
      JSON.parse(await readFile(discoveryCachePath(wikiDir), "utf8")),
    );
    if (
      !parsed.success ||
      parsed.data.repositoryKey !== identity.repositoryKey ||
      parsed.data.surveyHash !== hash(identity.survey) ||
      parsed.data.contextHash !== contextHash(identity)
    ) {
      return null;
    }
    return parsed.data.pages;
  } catch {
    return null;
  }
}

export async function writeDiscoveryCache(
  wikiDir: string,
  identity: DiscoveryCacheIdentity,
  pages: readonly ProposedPage[],
): Promise<void> {
  const path = discoveryCachePath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: DISCOVERY_CACHE_VERSION,
      repositoryKey: identity.repositoryKey,
      surveyHash: hash(identity.survey),
      contextHash: contextHash(identity),
      pages,
    }),
  );
}
