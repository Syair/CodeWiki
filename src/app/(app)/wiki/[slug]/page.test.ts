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
  readPageFreshness: vi.fn(),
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
vi.mock("@/lib/wiki/evidence-placement", () => ({
  openEvidencePlacement: deps.openEvidencePlacement,
}));
vi.mock("@/lib/wiki/page-freshness", () => ({
  readPageFreshness: deps.readPageFreshness,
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
    expect(deps.readPageFreshness).not.toHaveBeenCalled();
  });
});

describe("WikiPage freshness", () => {
  const source = ["---", "title: Auth", "type: module", "generated_at_sha: abc1234", "---", "", "Auth prose.", ""].join(
    "\n",
  );
  const frontmatter = { title: "Auth", type: "module", generated_at_sha: "abc1234", references: [] };

  function renderable() {
    deps.readPageFreshness.mockClear();
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.resolvePage.mockResolvedValue({
      page: { slug: "auth", source },
      id: null,
      canonicalUrl: "/wiki/auth",
      isCanonical: true,
    });
    deps.compilePageCached.mockResolvedValue({ content: null, frontmatter });
    deps.loadWikiPagesCached.mockResolvedValue([]);
    deps.headSha.mockResolvedValue("abc1234");
  }

  async function shellProps(): Promise<Record<string, unknown>> {
    const result = await WikiPage({ params: Promise.resolve({ slug: "auth" }), searchParams: Promise.resolve({}) });
    return (result as { props: Record<string, unknown> }).props;
  }

  it("reads Drift and the verdict through the one per-Page composition, on the placement it opened", async () => {
    renderable();
    const placement = { facts: { head: "abc1234" } };
    deps.openEvidencePlacement.mockResolvedValue(placement);
    const drift = { state: "fresh", refs: [], placement: { trunk: "main", newer: [], shallow: [], incomplete: false } };
    const verdict = { headline: "Up to date", remedy: null };
    deps.readPageFreshness.mockResolvedValue({ drift, lag: { kind: "known" }, verdict, basis: "main@abc1234abc12" });

    const props = await shellProps();
    expect(deps.readPageFreshness).toHaveBeenCalledTimes(1);
    expect(deps.readPageFreshness).toHaveBeenCalledWith(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      { key: "auth", frontmatter },
      { placement },
    );
    expect(props).toMatchObject({ drift, freshness: verdict });
  });

  it("renders the Page with no verdict when freshness cannot be read", async () => {
    renderable();
    deps.openEvidencePlacement.mockResolvedValue({ facts: {} });
    deps.readPageFreshness.mockRejectedValue(new Error("git exploded"));

    expect(await shellProps()).toMatchObject({ slug: "auth", drift: null, freshness: null });
  });
});
