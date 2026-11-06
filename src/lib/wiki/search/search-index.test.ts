import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _clearSearchIndexCache, buildSearchIndex } from "./search-index";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

describe("buildSearchIndex", () => {
  let dir: string;

  beforeEach(async () => {
    _clearSearchIndexCache();
    dir = await scratchDir("codewiki-search-");
    await mkdir(join(dir, ".codewiki"), { recursive: true });
  });

  afterEach(async () => {
    _clearSearchIndexCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("indexes page titles, headings, and references with display labels", async () => {
    const source = [
      "---",
      "title: Login flow",
      "type: flow",
      "generated_at_sha: abc1234",
      "references:",
      "  - kind: symbol",
      "    path: src/auth.ts",
      "    symbol: login",
      "  - kind: lines",
      "    path: config.ts",
      "    lines: [3, 9]",
      "  - kind: file",
      "    path: README.md",
      "---",
      "",
      "## How it starts",
      "",
      "Prose.",
      "",
      "## Token refresh",
    ].join("\n");
    await writeFile(join(dir, ".codewiki", "login-flow.mdx"), source, "utf8");

    const entries = await buildSearchIndex(join(dir, WIKI_DIR));
    expect(entries).toEqual([
      { kind: "page", id: null, slug: "login-flow", title: "Login flow", type: "flow" },
      {
        kind: "heading",
        id: null,
        slug: "login-flow",
        pageTitle: "Login flow",
        heading: "How it starts",
      },
      {
        kind: "heading",
        id: null,
        slug: "login-flow",
        pageTitle: "Login flow",
        heading: "Token refresh",
      },
      {
        kind: "reference",
        id: null,
        slug: "login-flow",
        pageTitle: "Login flow",
        label: "src/auth.ts # login",
      },
      {
        kind: "reference",
        id: null,
        slug: "login-flow",
        pageTitle: "Login flow",
        label: "config.ts:3-9",
      },
      {
        kind: "reference",
        id: null,
        slug: "login-flow",
        pageTitle: "Login flow",
        label: "README.md",
      },
    ]);
  });

  it("does not index headings hidden in CodeEmbed, Mermaid, or fences", async () => {
    const source = [
      "---",
      "title: Examples",
      "type: module",
      "generated_at_sha: abc1234",
      "references: []",
      "---",
      "",
      "<CodeEmbed path=\"src/example.ts\">{`## Fake CodeEmbed heading`}</CodeEmbed>",
      "<Mermaid chart={`flowchart LR",
      "## Fake Mermaid heading`} />",
      "```md",
      "## Fake fenced heading",
      "```",
      "",
      "## `Real` **heading**",
    ].join("\n");
    await writeFile(join(dir, ".codewiki", "examples.mdx"), source, "utf8");

    const entries = await buildSearchIndex(join(dir, WIKI_DIR));
    expect(entries.filter((entry) => entry.kind === "heading")).toEqual([
      {
        kind: "heading",
        id: null,
        slug: "examples",
        pageTitle: "Examples",
        heading: "`Real` **heading**",
      },
    ]);
  });

  it("skips unparseable pages and returns an empty index for an empty wiki", async () => {
    await writeFile(join(dir, ".codewiki", "bad.mdx"), "garbage", "utf8");
    expect(await buildSearchIndex(join(dir, WIKI_DIR))).toEqual([]);
  });

  it("uses injected pages instead of re-reading disk (COD-47)", async () => {
    const source = [
      "---",
      "title: Doc",
      "type: module",
      "generated_at_sha: abc1234",
      "---",
      "",
      "## Heads",
    ].join("\n");
    await writeFile(join(dir, ".codewiki", "doc.mdx"), source, "utf8");
    const pages = await loadWikiPages(join(dir, WIKI_DIR));

    // A bogus wikiDir proves the injected pages — not the disk — are indexed.
    const entries = await buildSearchIndex("/no/such/dir", pages);
    expect(entries).toContainEqual({
      kind: "page",
      id: null,
      slug: "doc",
      title: "Doc",
      type: "module",
    });
    expect(entries).toContainEqual({
      kind: "heading",
      id: null,
      slug: "doc",
      pageTitle: "Doc",
      heading: "Heads",
    });
  });

  it("caches a large unchanged corpus and invalidates create, update, move, and remove", async () => {
    const wikiDir = join(dir, WIKI_DIR);
    const source = (index: number, extra = "") =>
      [
        "---",
        `title: Page ${index}`,
        "type: module",
        "generated_at_sha: abc1234",
        "references: []",
        "---",
        "",
        `## Heading ${index}`,
        extra,
      ].join("\n");
    await Promise.all(
      Array.from({ length: 250 }, (_, index) =>
        writeFile(join(wikiDir, `page-${index}.mdx`), source(index), "utf8"),
      ),
    );

    let loads = 0;
    const loadPages: typeof loadWikiPages = async (target) => {
      loads += 1;
      return loadWikiPages(target);
    };

    const first = await buildSearchIndex(wikiDir, undefined, { loadPages });
    const unchanged = await buildSearchIndex(wikiDir, undefined, { loadPages });
    expect(unchanged).toBe(first);
    expect(loads).toBe(1);

    await writeFile(join(wikiDir, "page-new.mdx"), source(250), "utf8");
    await buildSearchIndex(wikiDir, undefined, { loadPages });
    expect(loads).toBe(2);

    await writeFile(join(wikiDir, "page-0.mdx"), source(0, "updated body"), "utf8");
    await buildSearchIndex(wikiDir, undefined, { loadPages });
    expect(loads).toBe(3);

    await rename(join(wikiDir, "page-1.mdx"), join(wikiDir, "page-moved.mdx"));
    await buildSearchIndex(wikiDir, undefined, { loadPages });
    expect(loads).toBe(4);

    await rm(join(wikiDir, "page-2.mdx"));
    const afterRemove = await buildSearchIndex(wikiDir, undefined, { loadPages });
    expect(loads).toBe(5);
    expect(afterRemove.filter((entry) => entry.kind === "page")).toHaveLength(250);
  });
});
