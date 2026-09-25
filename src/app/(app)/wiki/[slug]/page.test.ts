import { describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  notFound: vi.fn(),
  redirect: vi.fn(),
  resolveTarget: vi.fn(),
  resolvePage: vi.fn(),
  compilePageCached: vi.fn(),
  malformedPage: vi.fn(() => null),
  readerShell: vi.fn(() => null),
  loadWikiPagesCached: vi.fn(),
  headSha: vi.fn(),
  openEvidencePlacement: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: deps.notFound,
  redirect: deps.redirect,
}));
vi.mock("@/lib/wiki/target", () => ({
  resolveAppWikiTarget: deps.resolveTarget,
}));
vi.mock("@/lib/wiki/page-route", () => ({
  resolvePageRequest: deps.resolvePage,
}));
vi.mock("@/lib/wiki/compile-cache", () => ({
  compilePageCached: deps.compilePageCached,
}));
vi.mock("@/components/wiki/malformed-page", () => ({
  MalformedPageView: deps.malformedPage,
}));
vi.mock("@/components/wiki/reader-shell", () => ({
  ReaderShell: deps.readerShell,
}));
vi.mock("@/lib/wiki/wiki-index", () => ({
  loadWikiPagesCached: deps.loadWikiPagesCached,
}));
vi.mock("@/lib/git", () => ({
  systemGit: { headSha: deps.headSha },
}));
vi.mock("@/lib/wiki/wiki-pages", () => ({
  listPagesWithFrontmatter: vi.fn(),
}));
vi.mock("@/lib/drift", () => ({
  checkPageDrift: vi.fn(),
}));
vi.mock("@/lib/wiki/evidence-placement", () => ({
  openEvidencePlacement: deps.openEvidencePlacement,
}));
vi.mock("@/lib/wiki/related", () => ({
  relatedPagesForReader: vi.fn(),
}));
vi.mock("@/lib/wiki/page-url", () => ({
  withSearchParams: vi.fn(),
}));
vi.mock("@/lib/wiki/page-location-server", () => ({
  effectiveWikiLabelBase: vi.fn(),
}));

import WikiPage from "./page";

const malformedSource = [
  "---",
  "title: Broken citation",
  "type: module",
  "generated_at_sha: abc123",
  "---",
  "",
  '<Citation symbol="login" />',
].join("\n");

describe("WikiPage malformed reader boundary", () => {
  it("returns the repair view shape before real React content can render", async () => {
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.resolvePage.mockResolvedValue({
      page: { slug: "broken-citation", source: malformedSource },
      id: null,
      canonicalUrl: "/wiki/broken-citation",
      isCanonical: true,
    });

    const result = await WikiPage({
      params: Promise.resolve({ slug: "broken-citation" }),
      searchParams: Promise.resolve({}),
    });

    expect(result).toMatchObject({
      props: {
        slug: "broken-citation",
        source: malformedSource,
        errors: [expect.stringContaining('<Citation>: missing required "path" attribute')],
      },
    });
    expect(deps.malformedPage).not.toHaveBeenCalled();
    expect((result as { props: Record<string, unknown> }).props).toEqual({
      slug: "broken-citation",
      source: malformedSource,
      errors: [expect.stringContaining('<Citation>: missing required "path" attribute')],
    });
    expect(deps.compilePageCached).not.toHaveBeenCalled();
    expect(deps.loadWikiPagesCached).not.toHaveBeenCalled();
    // No git work for a Page that will not render: not even placement.
    expect(deps.openEvidencePlacement).not.toHaveBeenCalled();
  });
});
