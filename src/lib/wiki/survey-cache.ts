/**
 * Commit/content-aware reuse for the persisted Survey artifact.
 *
 * `.survey.md` remains the human-readable committed artifact. This machine-local
 * sidecar only records which repository snapshot produced its current contents.
 * A cache hit is therefore safe across process restarts without putting runtime
 * metadata into the markdown document.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicReplace } from "./atomic-file";
import { surveyCachePath, surveyPath } from "./layout";

const SURVEY_CACHE_VERSION = 1;

type SurveyCacheFile = {
  version: number;
  repositoryKey: string;
  surveyHash: string;
};

function surveyHash(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

export async function readCachedSurvey(
  wikiDir: string,
  repositoryKey: string,
): Promise<string | null> {
  try {
    const metadata = JSON.parse(
      await readFile(surveyCachePath(wikiDir), "utf8"),
    ) as Partial<SurveyCacheFile>;
    if (
      metadata.version !== SURVEY_CACHE_VERSION ||
      metadata.repositoryKey !== repositoryKey ||
      typeof metadata.surveyHash !== "string"
    ) {
      return null;
    }
    const markdown = await readFile(surveyPath(wikiDir), "utf8");
    if (!markdown.trim() || surveyHash(markdown) !== metadata.surveyHash) return null;
    return markdown;
  } catch {
    return null;
  }
}

export async function writeSurveyCache(
  wikiDir: string,
  repositoryKey: string,
  markdown: string,
): Promise<void> {
  const path = surveyCachePath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: SURVEY_CACHE_VERSION,
      repositoryKey,
      surveyHash: surveyHash(markdown),
    } satisfies SurveyCacheFile),
  );
}
