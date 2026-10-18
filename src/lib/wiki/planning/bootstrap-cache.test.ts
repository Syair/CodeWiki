import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { clustersPath } from "@/lib/wiki/runtime/layout";
import { readCachedBootstrap, writeBootstrapCache } from "./bootstrap-cache";
import { scratchDir } from "@/test/scratch-dir";

const page = {
  title: "Core area",
  type: "overview" as const,
  purpose: "The core area.",
  topic: "Document the core area.",
  candidate_references: [],
};

describe("bootstrap proposal cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await scratchDir("bootstrap-cache-");
    await writeFile(clustersPath(wikiDir), "{\"version\":1,\"areas\":[]}", "utf8");
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("reuses proposals for the same repository, Survey, and cluster artifact", async () => {
    await writeBootstrapCache({
      wikiDir,
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      pages: [page],
    });

    await expect(readCachedBootstrap({
      wikiDir,
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
    })).resolves.toEqual([page]);
  });

  it("rejects changed source, Survey, or cluster identity", async () => {
    const survey = "# Survey\nStable.";
    await writeBootstrapCache({
      wikiDir,
      repositoryKey: "repo-a",
      survey,
      pages: [page],
    });

    await expect(readCachedBootstrap({
      wikiDir,
      repositoryKey: "repo-b",
      survey,
    })).resolves.toBeNull();
    await expect(readCachedBootstrap({
      wikiDir,
      repositoryKey: "repo-a",
      survey: "# Survey\nChanged.",
    })).resolves.toBeNull();
    await writeFile(clustersPath(wikiDir), "{\"version\":1,\"areas\":[{}]}", "utf8");
    await expect(readCachedBootstrap({
      wikiDir,
      repositoryKey: "repo-a",
      survey,
    })).resolves.toBeNull();
  });
});
