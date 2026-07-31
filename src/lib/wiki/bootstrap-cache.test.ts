import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clustersPath } from "./layout";
import { readCachedBootstrap, writeBootstrapCache } from "./bootstrap-cache";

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
    wikiDir = await mkdtemp(join(tmpdir(), "bootstrap-cache-"));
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
