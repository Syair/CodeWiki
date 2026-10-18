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
vi.mock("@/lib/wiki/runtime/target", () => ({
  resolveAppWikiTarget: deps.resolveTarget,
}));
vi.mock("@/lib/wiki/page/page-route", () => ({
  resolvePageRequest: deps.resolvePage,
}));
vi.mock("@/lib/wiki/render/compile-cache", () => ({
  compilePageCached: deps.compilePageCached,
}));
vi.mock("@/components/wiki/malformed-page", () => ({
  MalformedPageView: deps.malformedPage,
}));
vi.mock("@/components/wiki/reader-shell", () => ({
  ReaderShell: deps.readerShell,
}));
vi.mock("@/lib/wiki/page/wiki-index", () => ({
  loadWikiPagesCached: deps.loadWikiPagesCached,
}));
// HEAD comes from the request's placement; a second rev-parse through
// systemGit would let HEAD and the verdict describe two checkouts.
vi.mock("@/lib/git", () => ({
  systemGit: { headSha: deps.headSha },
}));
vi.mock("@/lib/wiki/page/wiki-pages", () => ({
  listPagesWithFrontmatter: vi.fn(),
}));
vi.mock("@/lib/wiki/citations/evidence-placement", () => ({
  openEvidencePlacement: deps.openEvidencePlacement,
  LABEL_SHA_LENGTH: 12,
}));
vi.mock("@/lib/wiki/freshness/page-freshness", () => ({
  readPageFreshness: deps.readPageFreshness,
}));
vi.mock("@/lib/wiki/links/related", () => ({
  relatedPagesForReader: vi.fn(),
}));
vi.mock("@/lib/wiki/page/page-url", () => ({
  withSearchParams: vi.fn(),
}));
vi.mock("@/lib/wiki/page/page-location-server", () => ({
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

    expect((result as { type: unknown }).type).toBe(deps.malformedPage);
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
    deps.headSha.mockClear();
    deps.openEvidencePlacement.mockClear();
  }

  async function shellProps(): Promise<Record<string, unknown>> {
    const result = await WikiPage({ params: Promise.resolve({ slug: "auth" }), searchParams: Promise.resolve({}) });
    return (result as { props: Record<string, unknown> }).props;
  }

  it("reads Drift and the verdict through the one per-Page composition, on the placement it opened", async () => {
    renderable();
    const placement = { facts: { head: "abc1234" } };
    deps.openEvidencePlacement.mockResolvedValue(placement);
    const drift = { state: "fresh", refs: [], placement: { trunk: "main", newer: [], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false } };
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

  it("takes HEAD from the placement the verdict read, never from a second rev-parse", async () => {
    renderable();
    const head = "784ade4f0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    deps.openEvidencePlacement.mockResolvedValue({ facts: { head } });
    deps.readPageFreshness.mockResolvedValue({
      drift: { state: "fresh", refs: [], placement: { trunk: null } },
      lag: { kind: "known" },
      verdict: { remedy: null },
      remedy: null,
      basis: null,
      identityError: null,
    });

    const props = await shellProps();
    // At the basis label's length, as the drift dashboard prints HEAD.
    expect(props.currentHeadSha).toBe("784ade4f0a1b");
    expect(deps.headSha).not.toHaveBeenCalled();
    expect(deps.openEvidencePlacement).toHaveBeenCalledTimes(1);
  });

  it("hands the shell the verdict's remedy and the Trunk basis label", async () => {
    renderable();
    deps.openEvidencePlacement.mockResolvedValue({ facts: { head: null } });
    const remedy = {
      kind: "pull",
      instruction: "Pull main in the code repository before any write on this Page.",
    };
    deps.readPageFreshness.mockResolvedValue({
      drift: { state: "stale", refs: [], placement: { trunk: "main" } },
      lag: { kind: "known" },
      verdict: { remedy: "pull", recommended: null },
      remedy,
      basis: "origin/main@784ade4f0a1b",
      identityError: null,
    });

    expect(await shellProps()).toMatchObject({
      currentHeadSha: null,
      remedy,
      basis: "origin/main@784ade4f0a1b",
    });
  });

  it("hands the shell the trunk a confirmation names and the clone's configuration error", async () => {
    // The reader's confirm step names the trunk the placement judged against,
    // and its dialog shows the code.root error in place of freshness advice
    // (ADR-0059); both come from the one read, never a second one.
    renderable();
    deps.openEvidencePlacement.mockResolvedValue({ facts: { head: null } });
    const identityError = "CODEWIKI_TARGET (/elsewhere) is not the code repository this wiki documents.";
    deps.readPageFreshness.mockResolvedValue({
      drift: { state: "stale", refs: [], placement: { trunk: "trunk-b" } },
      lag: { kind: "known" },
      verdict: { remedy: null, recommended: null, wrongRepository: true },
      remedy: null,
      basis: null,
      identityError,
    });

    expect(await shellProps()).toMatchObject({ trunk: "trunk-b", identityError });
  });

  it("renders the Page with no verdict when freshness cannot be read", async () => {
    renderable();
    deps.openEvidencePlacement.mockResolvedValue({ facts: {} });
    deps.readPageFreshness.mockRejectedValue(new Error("git exploded"));

    expect(await shellProps()).toMatchObject({
      slug: "auth",
      drift: null,
      freshness: null,
      remedy: null,
      basis: null,
      trunk: null,
      identityError: null,
    });
  });

  it("renders the Page with no HEAD and no verdict when placement cannot open", async () => {
    renderable();
    deps.openEvidencePlacement.mockRejectedValue(new Error("no git"));

    expect(await shellProps()).toMatchObject({
      slug: "auth",
      currentHeadSha: null,
      drift: null,
      freshness: null,
    });
    expect(deps.headSha).not.toHaveBeenCalled();
  });
});
