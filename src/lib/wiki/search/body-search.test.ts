import { beforeEach, describe, expect, it, vi } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _clearPageBodyCorpusCache,
  loadPageBodyCorpus,
  pageBodyDocument,
  pageBodyHits,
  proseBlocks,
  searchPageBodies,
  type PageBodyDocument,
  type ProseBlock,
} from "./body-search";
import { foldCase } from "@/lib/util/text-fold";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { scratchDir } from "@/test/scratch-dir";

function loaded(slug: string, title: string, body: string): LoadedPage {
  const source = `---\nid: ${slug.toUpperCase()}\ntitle: ${title}\ntype: flow\n---\n\n${body}`;
  return {
    slug,
    source,
    frontmatter: { id: slug.toUpperCase(), title, type: "flow" } as NonNullable<
      LoadedPage["frontmatter"]
    >,
    body,
    id: slug.toUpperCase(),
  };
}

/** Blocks as authored, with the folded copy the matcher needs filled in. */
function doc(
  slug: string,
  title: string,
  blocks: Array<Omit<ProseBlock, "fold">>,
): PageBodyDocument {
  return {
    id: slug.toUpperCase(),
    slug,
    title,
    blocks: blocks.map((block) => ({ ...block, fold: foldCase(block.text) })),
  };
}

/** `fold` is derived; comparing it in every expectation would only add noise. */
const authored = (blocks: readonly ProseBlock[]) =>
  blocks.map(({ heading, text }) => ({ heading, text }));

describe("proseBlocks", () => {
  it("splits paragraphs and attributes each to the H2 above it", () => {
    const blocks = proseBlocks(
      [
        "Intro prose above any heading.",
        "",
        "## Detection",
        "",
        "Hashes are captured at generation time.",
        "",
        "## Repair",
        "",
        "A stale page is refreshed in place.",
      ].join("\n"),
    );

    expect(authored(blocks)).toEqual([
      { heading: null, text: "Intro prose above any heading." },
      { heading: "Detection", text: "Hashes are captured at generation time." },
      { heading: "Repair", text: "A stale page is refreshed in place." },
    ]);
  });

  it("carries a length-aligned folded copy of every block", () => {
    const [block] = proseBlocks("Drift Detection");
    expect(block.fold).toBe("drift detection");
    expect(block.fold).toHaveLength(block.text.length);
  });

  it("joins wrapped lines of one paragraph into a single block", () => {
    const blocks = proseBlocks("A sentence that continues\nonto a second line.");
    expect(authored(blocks)).toEqual([
      { heading: null, text: "A sentence that continues onto a second line." },
    ]);
  });

  it("excludes fenced code but keeps inline code searchable", () => {
    const blocks = proseBlocks(
      [
        "The `resolveAgent` seam binds a catalog id.",
        "",
        "```ts",
        "const secretIdentifier = 1;",
        "```",
        "",
        "Prose after the fence.",
      ].join("\n"),
    );

    expect(authored(blocks)).toEqual([
      { heading: null, text: "The resolveAgent seam binds a catalog id." },
      { heading: null, text: "Prose after the fence." },
    ]);
    expect(JSON.stringify(blocks)).not.toContain("secretIdentifier");
  });

  it("keeps angle-bracketed inline code, which is most of what gets searched", () => {
    const blocks = proseBlocks(
      "Use `<DataShape>` for a `Record<PageType, string>` at `<slug>--<id>.mdx`.",
    );
    expect(authored(blocks)).toEqual([
      {
        heading: null,
        text: "Use <DataShape> for a Record<PageType, string> at <slug>--<id>.mdx.",
      },
    ]);
  });

  it("leaves a bare comparison in prose alone", () => {
    const [block] = proseBlocks("Keep n < 10 and m > 3 for this pass.");
    expect(block.text).toBe("Keep n < 10 and m > 3 for this pass.");
  });

  it("drops JSX tags and their attributes, keeping child text", () => {
    const blocks = proseBlocks(
      '<Citation path="src/hidden.ts" symbol="hiddenSymbol" />\n\n<Note>Read this part.</Note>',
    );
    const text = blocks.map((block) => block.text).join(" ");
    expect(text).not.toContain("hidden.ts");
    expect(text).not.toContain("hiddenSymbol");
    expect(text).toContain("Read this part.");
  });

  it("drops a JSX tag whose attributes span lines", () => {
    const blocks = proseBlocks(
      [
        "<AtAGlance",
        '  purpose="Keep jurisdiction in page references."',
        '  inputs="Area file paths"',
        "/>",
        "",
        "Real prose here.",
      ].join("\n"),
    );
    const text = blocks.map((block) => block.text).join(" ");
    expect(text).not.toContain("AtAGlance");
    expect(text).not.toContain("jurisdiction");
    expect(text).toBe("Real prose here.");
  });

  it("does not let a multi-line Citation leak its path into the prose", () => {
    const blocks = proseBlocks(
      'Resolution runs through <Citation\n  path="src/lib/secret/leaked.ts"\n  symbol="leakedSymbol"\n/> and then stops.',
    );
    expect(JSON.stringify(blocks)).not.toContain("leakedSymbol");
    expect(searchPageBodies([doc("p", "P", authored(blocks))], "leakedSymbol")).toEqual(
      [],
    );
  });

  it("makes each table row its own block and drops the separator", () => {
    const blocks = proseBlocks(
      [
        "| Field | Meaning |",
        "| --- | --- |",
        "| unitsByPage | derived from map.pages |",
        "| slug | the on-disk key |",
      ].join("\n"),
    );
    expect(authored(blocks)).toEqual([
      { heading: null, text: "Field — Meaning" },
      { heading: null, text: "unitsByPage — derived from map.pages" },
      { heading: null, text: "slug — the on-disk key" },
    ]);
  });

  it("strips list, quote and emphasis markers but preserves snake_case", () => {
    const blocks = proseBlocks("- **Bold** point about generated_at_sha values");
    expect(authored(blocks)).toEqual([
      { heading: null, text: "Bold point about generated_at_sha values" },
    ]);
  });
});

describe("pageBodyDocument", () => {
  it("projects a loaded page down to title plus prose", () => {
    const document = pageBodyDocument(
      loaded("drift", "Drift detection", "## How\n\nHashes are compared."),
    );
    expect(document).toMatchObject({
      id: "DRIFT",
      slug: "drift",
      title: "Drift detection",
    });
    expect(authored(document!.blocks)).toEqual([
      { heading: "How", text: "Hashes are compared." },
    ]);
  });

  it("reads the parsed body, so frontmatter can never enter the corpus", () => {
    const document = pageBodyDocument(loaded("drift", "Drift", "Body prose."));
    expect(JSON.stringify(document)).not.toContain("type: flow");
  });

  it("skips a page whose frontmatter did not parse", () => {
    const page = loaded("broken", "Broken", "body");
    expect(pageBodyDocument({ ...page, frontmatter: null })).toBeNull();
  });
});

describe("searchPageBodies", () => {
  const corpus = [
    doc("lag", "Lag", [
      { heading: "Definition", text: "Lag counts commits after the anchor." },
      { heading: "Pairing", text: "Lag paired with drift is a trust signal." },
    ]),
    doc("drift", "Drift", [
      {
        heading: "Rollup",
        text: "Drift is detected per reference and then rolled up per page, while lag is counted separately over commits.",
      },
    ]),
    doc("coverage", "Coverage", [
      { heading: null, text: "Coverage counts files, never commits." },
    ]),
  ];

  it("returns nothing for an empty query", () => {
    expect(searchPageBodies(corpus, "   ")).toEqual([]);
  });

  it("requires every token to appear in one block", () => {
    // "coverage" and "lag" each appear in the corpus, but never together.
    expect(searchPageBodies(corpus, "coverage lag")).toEqual([]);
  });

  it("will not join two blocks of the same page to satisfy a query", () => {
    // The Lag page has "anchor" in one block and "trust" in another.
    expect(searchPageBodies(corpus, "anchor trust")).toEqual([]);
  });

  it("ranks a tight co-occurrence above a loose one", () => {
    const hits = searchPageBodies(corpus, "lag drift");
    expect(hits.map((hit) => hit.slug)).toEqual(["lag", "drift"]);
  });

  it("returns one hit per page, carrying the matching block's heading", () => {
    const hits = searchPageBodies(corpus, "lag");
    expect(hits.filter((hit) => hit.slug === "lag")).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      slug: "lag",
      pageTitle: "Lag",
      heading: "Definition",
    });
  });

  it("carries a null heading for prose above the first H2", () => {
    const [hit] = searchPageBodies(corpus, "files");
    expect(hit).toMatchObject({ slug: "coverage", heading: null });
  });

  it("ranks a whole-word match above one buried inside a longer word", () => {
    const buried = [
      // "ratio" occurs here only as the middle of "gene-ratio-n".
      doc("inside", "Inside", [
        { heading: null, text: "The generation and generation of pages." },
      ]),
      doc("word", "Word", [
        {
          heading: null,
          text: "A ratio measured across the generation of pages, and then some further prose to make this block the longer of the two.",
        },
      ]),
    ];
    // The buried page is shorter and tighter; whole words still outrank both.
    expect(searchPageBodies(buried, "generation ratio").map((h) => h.slug)).toEqual([
      "word",
      "inside",
    ]);
  });

  it("still matches mid-word, so an unfinished word keeps finding its page", () => {
    const hits = searchPageBodies(corpus, "refer");
    expect(hits.map((hit) => hit.slug)).toEqual(["drift"]);
  });

  it("ranks a repeated term above a single mention", () => {
    const repeated = [
      doc("once", "Once", [{ heading: null, text: "Coverage." }]),
      doc("often", "Often", [
        { heading: null, text: "Coverage, then coverage, and coverage again." },
      ]),
    ];
    expect(searchPageBodies(repeated, "coverage").map((h) => h.slug)).toEqual([
      "often",
      "once",
    ]);
  });

  it("ranks the shorter block first when the match count ties", () => {
    // Both mention "lag" exactly once, so count ties and length decides.
    expect(searchPageBodies(corpus, "lag").map((hit) => hit.slug)).toEqual([
      "lag",
      "drift",
    ]);
  });

  it("honours the result limit", () => {
    expect(searchPageBodies(corpus, "commits", { limit: 2 })).toHaveLength(2);
  });

  it("elides a passage around the match instead of returning the block", () => {
    const long = doc("long", "Long", [
      {
        heading: "Body",
        text: `${"filler word ".repeat(40)}NEEDLE${" trailing word".repeat(40)}`,
      },
    ]);
    const [hit] = searchPageBodies([long], "needle", { passageChars: 60 });
    expect(hit.passage).toContain("NEEDLE");
    expect(hit.passage.startsWith("…")).toBe(true);
    expect(hit.passage.endsWith("…")).toBe(true);
    expect(hit.passage.length).toBeLessThan(90);
  });

  it("never cuts a matched word in half at a tight passage budget", () => {
    const nested = doc("nested", "Nested", [
      { heading: null, text: "aaa detection bbb ccc ddd eee fff ggg hhh iii" },
    ]);
    // "tect" nests inside "detection", so the window must still close past it.
    const [hit] = searchPageBodies([nested], "detection tect", {
      passageChars: 12,
    });
    expect(hit.passage).toContain("detection");
  });

  it("returns a short block whole, with no elision", () => {
    const [hit] = searchPageBodies(corpus, "files");
    expect(hit.passage).toBe("Coverage counts files, never commits.");
  });

  it("matches case-insensitively", () => {
    expect(searchPageBodies(corpus, "LAG ANCHOR")).toHaveLength(1);
  });

  it("weights a whole-word match on the rare token above one on the common token", () => {
    // "tag" sits in every block; "drift" in two. A tight window around a
    // whole-word "tag" used to beat a looser one around a whole-word "drift";
    // rarity now makes the topic word decide.
    const rareWhole = doc("rare", "Rare", [
      { heading: null, text: "the stage is set for drift here" },
    ]);
    // "undrifted", not "drifting": a match that *begins* a word counts as
    // whole, so the rare token has to sit strictly mid-word here.
    const commonWhole = doc("common", "Common", [
      { heading: null, text: "tag this undrifted change" },
    ]);
    const filler = ["one", "two", "three"].map((n) =>
      doc(`filler-${n}`, n, [{ heading: null, text: `tag ${n}` }]),
    );
    const hits = searchPageBodies(
      [commonWhole, ...filler, rareWhole],
      "tag drift",
    );
    expect(hits.map((hit) => hit.slug)).toEqual(["rare", "common"]);
  });

  it("reports nothing missing on a strict match", () => {
    const [hit] = searchPageBodies(corpus, "lag drift");
    expect(hit.missing).toEqual([]);
  });

  describe("relaxed fallback", () => {
    it("stays strict unless asked, so the palette is unchanged", () => {
      expect(searchPageBodies(corpus, "coverage lag")).toEqual([]);
    });

    it("falls back to partial matches on a strict miss, naming what each lacks", () => {
      const hits = searchPageBodies(corpus, "coverage lag", { relax: true });
      const bySlug = Object.fromEntries(hits.map((hit) => [hit.slug, hit]));
      expect(bySlug.coverage.missing).toEqual(["lag"]);
      expect(bySlug.lag.missing).toEqual(["coverage"]);
      expect(bySlug.drift.missing).toEqual(["coverage"]);
    });

    it("never dilutes a full match with partial ones", () => {
      // "lag drift" matches strictly, so relax must not add the coverage page.
      const strict = searchPageBodies(corpus, "lag drift");
      const relaxed = searchPageBodies(corpus, "lag drift", { relax: true });
      expect(relaxed).toEqual(strict);
      expect(relaxed.every((hit) => hit.missing.length === 0)).toBe(true);
    });

    it("has nothing to relax for a single token", () => {
      expect(searchPageBodies(corpus, "nowhere", { relax: true })).toEqual([]);
    });

    it("ranks by rare-token coverage, so glue words cannot outrank the topic", () => {
      const glue = doc("glue", "Glue", [
        // Covers three tokens, all of them present in every other block too.
        { heading: null, text: "how does a widget render" },
      ]);
      const topic = doc("topic", "Topic", [
        // Covers one token — the only one that names the subject.
        { heading: null, text: "how does a page go stale" },
      ]);
      const other = doc("other", "Other", [
        { heading: null, text: "how does a build run" },
      ]);
      const hits = searchPageBodies([glue, other, topic], "how does a page go stale quickly", {
        relax: true,
      });
      expect(hits[0].slug).toBe("topic");
      expect(hits[0].missing).toEqual(["quickly"]);
    });

    it("answers a whole question with the passage that names its subject", () => {
      const hits = searchPageBodies(corpus, "how is lag paired with drift", {
        relax: true,
      });
      expect(hits[0].slug).toBe("lag");
      expect(hits[0].heading).toBe("Pairing");
      expect(hits[0].missing).toEqual(["how"]);
    });
  });
});

describe("loadPageBodyCorpus", () => {
  let wikiDir = "";

  beforeEach(() => {
    _clearPageBodyCorpusCache();
  });

  const write = (slug: string, body: string) =>
    writeFile(
      join(wikiDir, `${slug}.mdx`),
      [
        "---",
        `id: 01ABCDEF0123456789ABCDEF${slug.length % 10}H`,
        `title: ${slug}`,
        "type: flow",
        "generated_at_sha: abc1234",
        "references: []",
        "---",
        "",
        body,
        "",
      ].join("\n"),
      "utf8",
    );

  const withWiki = async (run: () => Promise<void>) => {
    wikiDir = await scratchDir("body-corpus-");
    try {
      await run();
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  };

  it("reuses the parsed corpus while the pages on disk are unchanged", async () => {
    await withWiki(async () => {
      await write("alpha", "The alpha page body.");
      const loadPages = vi.fn(
        (await import("@/lib/wiki/store/wiki-pages")).loadWikiPages,
      ) as unknown as typeof import("@/lib/wiki/store/wiki-pages").loadWikiPages;
      const spy = loadPages as unknown as ReturnType<typeof vi.fn>;

      const first = await loadPageBodyCorpus(wikiDir, { loadPages });
      const second = await loadPageBodyCorpus(wikiDir, { loadPages });

      expect(first).toBe(second);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  it("rebuilds when a page body changes", async () => {
    await withWiki(async () => {
      await write("alpha", "Original prose.");
      expect(await pageBodyHits(wikiDir, "original")).toHaveLength(1);

      await write("alpha", "Replacement prose.");
      expect(await pageBodyHits(wikiDir, "original")).toEqual([]);
      expect(await pageBodyHits(wikiDir, "replacement")).toHaveLength(1);
    });
  });

  it("rebuilds when a page is added and when one is removed", async () => {
    await withWiki(async () => {
      await write("alpha", "Shared prose here.");
      expect(await loadPageBodyCorpus(wikiDir)).toHaveLength(1);

      await write("beta", "Shared prose here too.");
      expect(await loadPageBodyCorpus(wikiDir)).toHaveLength(2);

      await rm(join(wikiDir, "beta.mdx"));
      expect(await loadPageBodyCorpus(wikiDir)).toHaveLength(1);
    });
  });

  it("serves one build to callers that arrive together", async () => {
    await withWiki(async () => {
      await write("alpha", "Concurrent prose.");
      const loadPages = vi.fn(
        (await import("@/lib/wiki/store/wiki-pages")).loadWikiPages,
      ) as unknown as typeof import("@/lib/wiki/store/wiki-pages").loadWikiPages;
      const spy = loadPages as unknown as ReturnType<typeof vi.fn>;

      const [a, b] = await Promise.all([
        loadPageBodyCorpus(wikiDir, { loadPages }),
        loadPageBodyCorpus(wikiDir, { loadPages }),
      ]);

      expect(a).toBe(b);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  it("treats a wiki that was never generated as empty, not an error", async () => {
    const missing = join(tmpdir(), "body-corpus-does-not-exist");
    await expect(loadPageBodyCorpus(missing)).resolves.toEqual([]);
    await expect(pageBodyHits(missing, "anything")).resolves.toEqual([]);
  });

  it("answers a blank query without loading anything", async () => {
    await withWiki(async () => {
      // A file where the wiki dir should be: any load of it fails.
      const notADir = join(wikiDir, "not-a-dir");
      await writeFile(notADir, "", "utf8");
      await expect(pageBodyHits(notADir, "word")).rejects.toThrow();
      await expect(pageBodyHits(notADir, "   ")).resolves.toEqual([]);
    });
  });
});
