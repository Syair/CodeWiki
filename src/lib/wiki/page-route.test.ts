import { describe, expect, it, vi } from "vitest";
import { buildRoutingMap } from "./routing-map";
import { resolvePageRequest, type PageRouteDeps } from "./page-route";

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
});
