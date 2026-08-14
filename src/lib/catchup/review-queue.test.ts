import { describe, it, expect } from "vitest";
import {
  buildReviewQueue,
  excerptFromBody,
  type ReviewQueueMeta,
} from "./review-queue";
import { newPageId } from "@/lib/wiki/id";

function meta(over: Partial<ReviewQueueMeta>): ReviewQueueMeta {
  return {
    id: null,
    slug: "s",
    title: "T",
    provenance: "agent-expand",
    generatedAt: null,
    parent: null,
    excerpt: null,
    ...over,
  };
}

describe("buildReviewQueue", () => {
  it("includes selection + agent-expand + direct and excludes outline", () => {
    const metas = [
      meta({ id: "a", slug: "a", provenance: "agent-expand" }),
      meta({ id: "b", slug: "b", provenance: "selection" }),
      meta({ id: "c", slug: "c", provenance: "outline" }),
      meta({ id: "d", slug: "d", provenance: null }),
      meta({ id: "e", slug: "e", provenance: "direct" }),
    ];
    expect(buildReviewQueue(metas, [], null).map((i) => i.slug)).toEqual([
      "a",
      "e",
      "b",
    ]);
  });

  it("groups direct with agent-expand ahead of selection, and accept dismisses it", () => {
    const metas = [
      meta({ id: "sel", slug: "sel", provenance: "selection", generatedAt: "2026-06-03T00:00:00Z" }),
      meta({ id: "dir", slug: "dir", provenance: "direct", generatedAt: "2026-06-02T00:00:00Z" }),
      meta({ id: "ag", slug: "ag", provenance: "agent-expand", generatedAt: "2026-06-01T00:00:00Z" }),
    ];
    expect(buildReviewQueue(metas, [], null).map((i) => i.slug)).toEqual([
      "dir",
      "ag",
      "sel",
    ]);
    expect(buildReviewQueue(metas, ["dir"], null).map((i) => i.slug)).toEqual([
      "ag",
      "sel",
    ]);
  });

  it("groups agent-expand before selection, then newest-first within a group", () => {
    const metas = [
      meta({ id: "sel-old", slug: "sel-old", provenance: "selection", generatedAt: "2026-06-01T00:00:00Z" }),
      meta({ id: "ag-old", slug: "ag-old", provenance: "agent-expand", generatedAt: "2026-06-02T00:00:00Z" }),
      meta({ id: "ag-new", slug: "ag-new", provenance: "agent-expand", generatedAt: "2026-06-05T00:00:00Z" }),
      meta({ id: "sel-new", slug: "sel-new", provenance: "selection", generatedAt: "2026-06-04T00:00:00Z" }),
    ];
    expect(buildReviewQueue(metas, [], null).map((i) => i.slug)).toEqual([
      "ag-new",
      "ag-old",
      "sel-new",
      "sel-old",
    ]);
  });

  it("drops pages already in the reviewed-set", () => {
    const metas = [
      meta({ id: "a", slug: "a" }),
      meta({ id: "b", slug: "b" }),
    ];
    expect(buildReviewQueue(metas, ["a"], null).map((i) => i.slug)).toEqual([
      "b",
    ]);
  });

  it("windows by the baseline timestamp", () => {
    const metas = [
      meta({
        id: newPageId(Date.parse("2026-06-01T00:00:00Z")),
        slug: "old",
        generatedAt: "2026-06-01T00:00:00Z",
      }),
      meta({
        id: newPageId(Date.parse("2026-06-10T00:00:00Z")),
        slug: "new",
        generatedAt: "2026-06-10T00:00:00Z",
      }),
    ];
    expect(
      buildReviewQueue(metas, [], "2026-06-05T00:00:00Z").map((i) => i.slug),
    ).toEqual(["new"]);
  });

  it("uses the bulk identity baseline instead of generated_at for updates", () => {
    const metas = [
      meta({
        id: "existing",
        slug: "existing",
        generatedAt: "2026-06-20T00:00:00Z",
      }),
      meta({
        id: "created",
        slug: "created",
        generatedAt: "2026-06-01T00:00:00Z",
      }),
    ];
    expect(
      buildReviewQueue(metas, [], "2026-06-05T00:00:00Z", ["existing"]).map(
        (item) => item.slug,
      ),
    ).toEqual(["created"]);
  });

  it("uses the slug as the stable baseline identity for id-less pages", () => {
    const metas = [
      meta({ id: null, slug: "legacy", generatedAt: "2026-06-20T00:00:00Z" }),
      meta({ id: null, slug: "new-legacy", generatedAt: null }),
    ];
    expect(
      buildReviewQueue(metas, [], "2026-06-01T00:00:00Z", ["slug:legacy"]).map(
        (item) => item.slug,
      ),
    ).toEqual(["new-legacy"]);
  });

  it("keeps legacy records conservative for non-ULID ids", () => {
    const metas = [
      meta({
        id: "legacy-uuid",
        slug: "legacy",
        generatedAt: "2026-06-20T00:00:00Z",
      }),
    ];
    expect(buildReviewQueue(metas, [], "2026-06-01T00:00:00Z")).toEqual([]);
  });

  it("keeps id-less pages (accept can't dismiss what it can't key)", () => {
    const metas = [meta({ id: null, slug: "noid" })];
    expect(buildReviewQueue(metas, [], null).map((i) => i.slug)).toEqual([
      "noid",
    ]);
  });

  it("resolves the parent breadcrumb title", () => {
    const metas = [
      meta({ id: "parent", slug: "parent", title: "Parent Page", provenance: "outline" }),
      meta({ id: "child", slug: "child", provenance: "agent-expand", parent: "parent" }),
    ];
    const q = buildReviewQueue(metas, [], null);
    expect(q).toHaveLength(1);
    expect(q[0].parentTitle).toBe("Parent Page");
  });
});

describe("excerptFromBody", () => {
  it("returns the first prose paragraph, skipping headings and JSX", () => {
    const body = "# Title\n\n<Note>hi</Note>\n\nThe login flow starts at the handler.";
    expect(excerptFromBody(body)).toBe("The login flow starts at the handler.");
  });

  it("strips markdown emphasis and truncates", () => {
    const body = "This is **very** important prose that runs on " + "x".repeat(200);
    const out = excerptFromBody(body, 40);
    expect(out?.length).toBeLessThanOrEqual(40);
    expect(out).not.toContain("**");
    expect(out?.endsWith("…")).toBe(true);
  });

  it("returns null for a body with no prose", () => {
    expect(excerptFromBody("# Only a heading\n\n```\ncode\n```")).toBeNull();
  });
});
