import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSearchIndex } from "./search-index";
import { loadWikiPages } from "./wiki-pages";
import { WIKI_DIR } from "./read";

describe("buildSearchIndex", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-search-"));
    await mkdir(join(dir, ".codewiki"), { recursive: true });
  });

  afterEach(async () => {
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
});
