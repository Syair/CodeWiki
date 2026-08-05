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
import { buildOutlinePrompt } from "./outline-prompts";
import { ProposedPageSchema, type ProposedPage } from "./outline-schema";

/**
 * v2: `contextHash` → `promptHash` (see {@link promptHash}). Old entries fail
 * the version literal, parse as a miss, and are overwritten on the next run.
 */
const DISCOVERY_CACHE_VERSION = 2;

const DiscoveryCacheSchema = z.object({
  version: z.literal(DISCOVERY_CACHE_VERSION),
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
      parsed.data.promptHash !== promptHash(identity)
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
      promptHash: promptHash(identity),
      pages,
    }),
  );
}
