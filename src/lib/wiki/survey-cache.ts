/**
 * Commit/content-aware reuse for the persisted Survey artifact.
 *
 * `.survey.md` remains the human-readable committed artifact. This machine-local
 * sidecar only records which repository snapshot produced its current contents.
 * A cache hit is therefore safe across process restarts without putting runtime
 * metadata into the markdown document.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { surveyCachePath, surveyPath } from "./layout";
import { versionedArtifact } from "./versioned-artifact";
import { ensureWikiCacheDir } from "./wiki-dir-hygiene";

const SURVEY_CACHE_VERSION = 1;

const SurveyCacheSchema = z.object({
  repositoryKey: z.string(),
  surveyHash: z.string(),
});

function surveyHash(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

function cache(wikiDir: string) {
  return versionedArtifact({
    path: surveyCachePath(wikiDir),
    version: SURVEY_CACHE_VERSION,
    schema: SurveyCacheSchema,
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readCachedSurvey(
  wikiDir: string,
  repositoryKey: string,
): Promise<string | null> {
  // The sidecar alone is not a hit: the markdown it describes must still be
  // present and byte-identical, so a hand-edited `.survey.md` re-surveys.
  const matched: { markdown?: string } = {};
  const metadata = await cache(wikiDir).read(async (value) => {
    if (value.repositoryKey !== repositoryKey) return false;
    const contents = await readFile(surveyPath(wikiDir), "utf8");
    if (!contents.trim() || surveyHash(contents) !== value.surveyHash) return false;
    matched.markdown = contents;
    return true;
  });
  return metadata === null ? null : matched.markdown ?? null;
}

export async function writeSurveyCache(
  wikiDir: string,
  repositoryKey: string,
  markdown: string,
): Promise<void> {
  await cache(wikiDir).write({ repositoryKey, surveyHash: surveyHash(markdown) });
}
