import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCachedDiscovery, writeDiscoveryCache } from "./discovery-cache";

const page = {
  title: "Request lifecycle",
  type: "flow" as const,
  purpose: "The request lifecycle.",
  topic: "Document the request lifecycle.",
  candidate_references: [],
};

describe("Discovery proposal cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "discovery-cache-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("reuses proposals for identical source, Survey, and wiki context", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, identity)).resolves.toEqual([page]);
  });

  it("rejects a changed repository, Survey, or wiki context", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      repositoryKey: "repo-b",
    })).resolves.toBeNull();
    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      survey: "# Survey\nChanged.",
    })).resolves.toBeNull();
    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      planningBrief: "{\"pages\":[{\"id\":\"new\"}]}",
    })).resolves.toBeNull();
  });
});
