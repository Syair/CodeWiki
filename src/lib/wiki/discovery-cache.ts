/**
 * Persistent reuse of Discovery page proposals.
 *
 * A normal Planning restart may reuse the exact proposal set that the Outline
 * Agent produced for the same source snapshot, Survey, and wiki prompt context.
 * Explicit Re-propose bypasses this cache at the orchestrator.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import type { PageSummary } from "./read";
import { discoveryCachePath } from "./layout";
import { buildOutlinePrompt } from "./outline-prompts";
import { ProposedPageSchema, type ProposedPage } from "./outline-schema";
import { versionedArtifact } from "./versioned-artifact";
import { ensureWikiCacheDir } from "./wiki-dir-hygiene";

/**
 * v2: `contextHash` → `promptHash` (see {@link promptHash}). Old entries fail
 * the version literal, parse as a miss, and are overwritten on the next run.
 */
const DISCOVERY_CACHE_VERSION = 2;

const DiscoveryCacheSchema = z.object({
  repositoryKey: z.string(),
  surveyHash: z.string(),
  promptHash: z.string(),
  pages: z.array(ProposedPageSchema),
});

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Fingerprint of the exact first-attempt Outline prompt the Agent would
 * receive — not of the raw `PageSummary[]`. Summaries carry fields the prompt
 * never renders (`generatedAt`, `id`, `parent`, `role`, `slug`), and when a
 * planning brief is present it replaces the page list in the prompt entirely;
 * hashing the full structs therefore turned every wiki-only write (a regen's
 * `generated_at` bump, a consolidation re-parent, an id stamp) into a spurious
 * miss that re-spent a whole Outline invocation. Hashing the built prompt
 * follows the scout cache's discipline (`scout-cache.ts`): the key covers
 * everything the Agent sees and nothing it doesn't, so a prompt-template edit
 * invalidates on its own — no manual version bump. `validationErrors` stays
 * out: the cache is consulted before attempt 1, and a retry is the Agent's
 * own noise, not part of run identity.
 */
function promptHash(input: {
  survey: string;
  existingPages: readonly PageSummary[];
  planningBrief?: string;
}): string {
  return hash(
    buildOutlinePrompt({
      survey: input.survey,
      existingPages: [...input.existingPages],
      planningBrief: input.planningBrief,
    }),
  );
}

export type DiscoveryCacheIdentity = {
  repositoryKey: string;
  survey: string;
  existingPages: readonly PageSummary[];
  planningBrief?: string;
};

function cache(wikiDir: string) {
  return versionedArtifact({
    path: discoveryCachePath(wikiDir),
    version: DISCOVERY_CACHE_VERSION,
    schema: DiscoveryCacheSchema,
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readCachedDiscovery(
  wikiDir: string,
  identity: DiscoveryCacheIdentity,
): Promise<ProposedPage[] | null> {
  const entry = await cache(wikiDir).read((value) =>
    value.repositoryKey === identity.repositoryKey &&
    value.surveyHash === hash(identity.survey) &&
    value.promptHash === promptHash(identity),
  );
  return entry?.pages ?? null;
}

export async function writeDiscoveryCache(
  wikiDir: string,
  identity: DiscoveryCacheIdentity,
  pages: readonly ProposedPage[],
): Promise<void> {
  await cache(wikiDir).write({
    repositoryKey: identity.repositoryKey,
    surveyHash: hash(identity.survey),
    promptHash: promptHash(identity),
    pages: [...pages],
  });
}
