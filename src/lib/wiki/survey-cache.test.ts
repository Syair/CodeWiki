import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { surveyPath } from "./layout";
import { readCachedSurvey, writeSurveyCache } from "./survey-cache";

describe("Survey cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "survey-cache-"));
    await mkdir(wikiDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("reuses only the Survey bound to the current repository key", async () => {
    const survey = "# Survey\nStable source.";
    await writeFile(surveyPath(wikiDir), survey, "utf8");
    await writeSurveyCache(wikiDir, "repo-a", survey);

    await expect(readCachedSurvey(wikiDir, "repo-a")).resolves.toBe(survey);
    await expect(readCachedSurvey(wikiDir, "repo-b")).resolves.toBeNull();
  });

  it("rejects a manually edited Survey artifact", async () => {
    const survey = "# Survey\nOriginal.";
    await writeFile(surveyPath(wikiDir), survey, "utf8");
    await writeSurveyCache(wikiDir, "repo-a", survey);
    await writeFile(surveyPath(wikiDir), "# Survey\nEdited.", "utf8");

    await expect(readCachedSurvey(wikiDir, "repo-a")).resolves.toBeNull();
  });
});
