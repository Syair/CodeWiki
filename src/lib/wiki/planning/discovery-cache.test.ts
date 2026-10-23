import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PageSummary } from "@/lib/wiki/page/read";
import { discoveryCachePath } from "@/lib/wiki/runtime/layout";
import { readCachedDiscovery, writeDiscoveryCache } from "./discovery-cache";
import { scratchDir } from "@/test/scratch-dir";

const page = {
  title: "Request lifecycle",
  type: "flow" as const,
  purpose: "The request lifecycle.",
  topic: "Document the request lifecycle.",
  candidate_references: [],
};

const summary = (over: Partial<PageSummary> = {}): PageSummary => ({
  slug: "request-lifecycle",
  title: "Request lifecycle",
  type: "flow",
  role: null,
  generatedAt: "2026-01-01T00:00:00.000Z",
  id: "pg-a",
  parent: null,
  ...over,
});

describe("Discovery proposal cache", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await scratchDir("discovery-cache-");
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("reuses proposals for identical source, Survey, and wiki context", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, identity)).resolves.toEqual([page]);
  });

  it("rejects a changed repository or Survey", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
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
  });

  // The key is the prompt projection, not the raw PageSummary structs: a
  // regen bumps `generated_at`, a consolidation re-parents, an id migration
  // stamps ids — none of which the Outline Agent can observe. Hashing those
  // fields (the pre-v2 key) made every wiki-only write a spurious miss that
  // re-spent a full Outline invocation.
  it("still hits when only fields the prompt never renders change", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
      planningBrief: undefined,
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      existingPages: [summary({
        slug: "renamed-slug",
        role: "content",
        generatedAt: "2026-08-05T12:00:00.000Z",
        id: "pg-b",
        parent: "pg-root",
      })],
    })).resolves.toEqual([page]);
  });

  it("rejects a title or type change when the page list is rendered", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
      planningBrief: undefined,
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      existingPages: [summary({ title: "Response lifecycle" })],
    })).resolves.toBeNull();
    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      existingPages: [summary({ type: "module" })],
    })).resolves.toBeNull();
  });

  it("rejects a changed planning brief when pages exist", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      planningBrief: "{\"pages\":[{\"id\":\"new\"}]}",
    })).resolves.toBeNull();
  });

  // When a brief is present it *replaces* the page list in the prompt, so a
  // title edit is invisible to the Agent — byte-identical prompt, must hit.
  it("hits on a title change when the brief replaces the page list", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      existingPages: [summary({ title: "Response lifecycle" })],
    })).resolves.toEqual([page]);
  });

  // Fresh-run branch: with zero existing pages the prompt renders neither the
  // list nor the brief, so the brief cannot reach the Agent at all.
  it("hits on a brief change when no pages exist to render it", async () => {
    const identity = {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [],
      planningBrief: "{\"pages\":[]}",
    };
    await writeDiscoveryCache(wikiDir, identity, [page]);

    await expect(readCachedDiscovery(wikiDir, {
      ...identity,
      planningBrief: "{\"pages\":[{\"id\":\"new\"}]}",
    })).resolves.toEqual([page]);
  });

  it("treats a pre-v2 entry as a miss, not an error", async () => {
    const path = discoveryCachePath(wikiDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      version: 1,
      repositoryKey: "repo-a",
      surveyHash: "stale",
      contextHash: "stale",
      pages: [page],
    }), "utf8");

    await expect(readCachedDiscovery(wikiDir, {
      repositoryKey: "repo-a",
      survey: "# Survey\nStable.",
      existingPages: [summary()],
    })).resolves.toBeNull();
  });
});
