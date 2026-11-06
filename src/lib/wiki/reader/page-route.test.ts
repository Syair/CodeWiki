import { describe, expect, it, vi } from "vitest";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import {
  DEFAULT_PAGE_ROUTE_DEPS,
  resolvePageRequest,
  type PageRouteDeps,
} from "./page-route";

const ID = "01KVX7VWB4F86C0BWZD2EKVRKK";
const SLUG = "old-storage-name";
const TITLE = "Current Page Title";
const SOURCE = [
  "---",
  `id: ${ID}`,
  `title: ${TITLE}`,
  "type: flow",
  "generated_at_sha: abc1234",
  "---",
  "Body",
].join("\n");

describe("resolvePageRequest", () => {
  it("uses the request-scoped cached corpus seam for fallback reads", () => {
    expect(DEFAULT_PAGE_ROUTE_DEPS.loadCorpus).toBe(loadWikiPagesCached);
  });

  it("resolves an id-bearing URL without scanning every page", async () => {
    const map = buildRoutingMap([
      {
        id: ID,
        slug: SLUG,
        title: TITLE,
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: [],
      },
    ]);
    const loadCorpus = vi.fn(async () => [
      {
        id: ID,
        slug: SLUG,
        source: SOURCE,
        frontmatter: null,
        body: null,
      },
    ]);
    const deps: PageRouteDeps = {
      loadMap: vi.fn(async () => map),
      readOne: vi.fn(async () => ({ slug: SLUG, source: SOURCE, path: `${SLUG}.mdx` })),
      loadCorpus,
    };

    const result = await resolvePageRequest(
      `current-page-title--${ID}`,
      ".codewiki",
      deps,
    );

    expect(result?.page.slug).toBe(SLUG);
    expect(deps.loadMap).toHaveBeenCalledOnce();
    expect(deps.readOne).toHaveBeenCalledWith(SLUG, ".codewiki");
    expect(loadCorpus).not.toHaveBeenCalled();
  });

  it("matches map ids case-insensitively and keeps the first duplicate", async () => {
    const map = buildRoutingMap([
      {
        id: ID.toLowerCase(),
        slug: "first-page",
        title: "First page",
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: [],
      },
      {
        id: ID,
        slug: "second-page",
        title: "Second page",
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: [],
      },
    ]);
    const source = SOURCE.replace(SLUG, "first-page").replace(TITLE, "First page").replace(ID, ID.toLowerCase());
    const readOne = vi.fn(async (slug: string) =>
      slug === "first-page" ? { slug, source, path: `${slug}.mdx` } : null,
    );
    const result = await resolvePageRequest(
      `first-page--${ID.toLowerCase()}`,
      ".codewiki",
      { loadMap: vi.fn(async () => map), readOne, loadCorpus: vi.fn(async () => []) },
    );
    expect(result?.page.slug).toBe("first-page");
    expect(readOne).toHaveBeenCalledWith("first-page", ".codewiki");
  });

  it("uses one cached corpus fallback read when the map misses", async () => {
    const fallbackSource = SOURCE.replace(SLUG, "fallback-page");
    const loadCorpus = vi.fn(async () => [
      {
        id: ID.toLowerCase(),
        slug: "fallback-page",
        source: fallbackSource,
        frontmatter: null,
        body: null,
      },
      {
        id: ID,
        slug: "duplicate-page",
        source: fallbackSource.replace("fallback-page", "duplicate-page"),
        frontmatter: null,
        body: null,
      },
    ]);
    const result = await resolvePageRequest(
      `current-page-title--${ID.toLowerCase()}`,
      ".codewiki",
      {
        loadMap: vi.fn(async () => buildRoutingMap([])),
        readOne: vi.fn(async () => null),
        loadCorpus,
      },
    );
    expect(result?.page.slug).toBe("fallback-page");
    expect(loadCorpus).toHaveBeenCalledOnce();
  });
});
