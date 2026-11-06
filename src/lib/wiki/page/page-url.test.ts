import { describe, expect, it } from "vitest";
import {
  canonicalPageUrl,
  consolidateUrl,
  pageUrl,
  parseConsolidateMode,
  parseCanonicalPageSegment,
  parsePlanScope,
  planUrl,
  resolvePageSegment,
  withSearchParams,
} from "./page-url";

const ID = "01KVVYDKKCYH7BVQH2V7XA6S04";
const COVERAGE_ID = "01KVVYDKKCYH7BVQH2V7XA6S05";
const MODELS_ID = "01KVVYDKKCYH7BVQH2V7XA6S06";

describe("canonicalPageUrl", () => {
  it("combines the current title slug with the immutable page id", () => {
    expect(canonicalPageUrl({ id: ID, title: "Code Graph Architecture" })).toBe(
      `/wiki/code-graph-architecture--${ID}`,
    );
  });

  it("uses the page fallback for a title with no ASCII slug characters", () => {
    expect(canonicalPageUrl({ id: ID, title: "???" })).toBe(`/wiki/page--${ID}`);
  });

  it("falls back to the storage slug for a pre-id page", () => {
    expect(pageUrl({ id: null, title: "Current title", slug: "legacy-file" })).toBe(
      "/wiki/legacy-file",
    );
  });
});

describe("parseCanonicalPageSegment", () => {
  it("extracts identity from a hybrid segment", () => {
    expect(parseCanonicalPageSegment(`old-readable-title--${ID}`)).toEqual({
      id: ID,
      titleSlug: "old-readable-title",
    });
  });

  it("normalizes a lowercase copied id", () => {
    expect(parseCanonicalPageSegment(`title--${ID.toLowerCase()}`)?.id).toBe(ID);
  });

  it("does not mistake legacy storage slugs or malformed ids for hybrid URLs", () => {
    expect(parseCanonicalPageSegment("code-graph-area-bootstrap")).toBeNull();
    expect(parseCanonicalPageSegment("title--not-a-page-id")).toBeNull();
  });
});

describe("withSearchParams", () => {
  it("preserves scalar and repeated query parameters across a redirect", () => {
    expect(
      withSearchParams("/wiki/page--ID", {
        h: "Details",
        tag: ["one", "two"],
        omitted: undefined,
      }),
    ).toBe("/wiki/page--ID?h=Details&tag=one&tag=two");
  });
});

describe("resolvePageSegment", () => {
  const pages = [
    { id: ID, slug: "old-file-name", title: "Current Page Title" },
    { id: null, slug: "pre-id-page", title: "Pre-ID page" },
    { id: COVERAGE_ID, slug: "coverage-2", title: "Coverage" },
    { id: MODELS_ID, slug: "models-2", title: "Models" },
  ];

  it("resolves legacy storage URLs and supplies the current canonical URL", () => {
    expect(resolvePageSegment("old-file-name", pages)).toMatchObject({
      canonicalUrl: `/wiki/current-page-title--${ID}`,
      isCanonical: false,
    });
  });

  it("resolves stale readable titles by id", () => {
    expect(resolvePageSegment(`former-title--${ID}`, pages)).toMatchObject({
      canonicalUrl: `/wiki/current-page-title--${ID}`,
      isCanonical: false,
    });
  });

  it.each([
    ["coverage-2", `/wiki/coverage--${COVERAGE_ID}`],
    ["models-2", `/wiki/models--${MODELS_ID}`],
  ])("keeps the suffixed legacy URL %s resolvable", (legacySlug, canonicalUrl) => {
    expect(resolvePageSegment(legacySlug, pages)).toMatchObject({
      canonicalUrl,
      isCanonical: false,
    });
  });

  it("recognizes the current canonical URL and preserves pre-id pages", () => {
    expect(resolvePageSegment(`current-page-title--${ID}`, pages)?.isCanonical).toBe(true);
    expect(resolvePageSegment("pre-id-page", pages)?.isCanonical).toBe(true);
  });

  it("returns null for an unknown id or storage slug", () => {
    expect(resolvePageSegment(`title--01KVVYDKKCYH7BVQH2V7XA6S09`, pages)).toBeNull();
    expect(resolvePageSegment("missing-page", pages)).toBeNull();
  });
});

describe("planUrl", () => {
  it("writes the scope links the plan route reads back", () => {
    expect(planUrl({ kind: "coverage" })).toBe("/wiki/plan?scope=coverage");
    expect(planUrl({ kind: "area", slug: "drift-engine" })).toBe(
      "/wiki/plan?scope=area&slug=drift-engine",
    );
    for (const intent of [
      { kind: "coverage" as const },
      { kind: "discovery" as const },
      { kind: "area" as const, slug: "drift-engine" },
    ]) {
      const query = Object.fromEntries(new URL(planUrl(intent), "http://x").searchParams);
      expect(parsePlanScope(query)).toEqual(intent);
    }
  });

  it("reads a plain visit, an Area with no slug and an unknown scope as no scope", () => {
    expect(parsePlanScope({})).toBeNull();
    expect(parsePlanScope({ scope: "area" })).toBeNull();
    expect(parsePlanScope({ scope: "default" })).toBeNull();
  });
});

describe("consolidateUrl", () => {
  it("writes the mode links the consolidate route reads back", () => {
    expect(consolidateUrl()).toBe("/wiki/consolidate");
    expect(consolidateUrl("refresh-areas")).toBe("/wiki/consolidate?refresh=areas");
    for (const mode of ["standard", "refresh-areas"] as const) {
      const query = Object.fromEntries(new URL(consolidateUrl(mode), "http://x").searchParams);
      expect(parseConsolidateMode(query)).toBe(mode);
    }
    expect(parseConsolidateMode({ refresh: "pages" })).toBe("standard");
  });
});
