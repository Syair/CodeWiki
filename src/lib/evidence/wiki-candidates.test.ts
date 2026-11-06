import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { scratchDir } from "@/test/scratch-dir";
import {
  contentTerms,
  lexicalTerms,
  loadWikiSections,
  pageSections,
  queryTerms,
  questionIdentifiers,
  sectionId,
  wikiCandidates,
  wikiSections,
  type WikiSection,
} from "./wiki-candidates";

function page(
  slug: string,
  body: string,
  references: unknown[] = [],
  frontmatter: Record<string, unknown> = {},
): LoadedPage {
  return {
    slug,
    source: body,
    body,
    id: `pg_${slug}`,
    frontmatter: {
      title: slug.replace(/-/g, " "),
      type: "flow",
      purpose: `What ${slug} does.`,
      generated_at_sha: "0".repeat(40),
      references,
      capabilities: [],
      ...frontmatter,
    } as unknown as LoadedPage["frontmatter"],
  };
}

function section(slug: string, text: string, extra: Partial<WikiSection> = {}): WikiSection {
  return {
    slug,
    pageId: null,
    title: slug,
    purpose: "",
    heading: null,
    index: 0,
    text,
    referencePaths: [],
    referenceSymbols: [],
    parentId: null,
    links: [],
    ...extra,
  };
}

describe("terms", () => {
  it("folds, splits and stems plurals", () => {
    expect(lexicalTerms("Agent invocations, pools; queries")).toEqual([
      "agent",
      "invocation",
      "pool",
      "query",
    ]);
  });

  it("keeps a text's content terms in reading order, repeats included", () => {
    expect(contentTerms("Where does the pool bound the pool's invocations?")).toEqual([
      "pool",
      "bound",
      "pool",
      "invocation",
    ]);
  });

  it("keeps a question's distinct content terms", () => {
    expect(queryTerms("How does the pool bound the pool's invocations?")).toEqual([
      "pool",
      "bound",
      "invocation",
    ]);
  });

  it("finds identifiers a question names", () => {
    expect(questionIdentifiers("Why does `poolFor` call acquire_capacity and Agent?")).toEqual([
      "acquire_capacity",
      "poolFor",
    ]);
  });
});

describe("pageSections", () => {
  it("splits a Page's prose under each H2 and carries its references", () => {
    const sections = pageSections(
      page("capacity", "Intro prose.\n\nMore intro.\n\n## Queue\n\nWaiters queue.\n\n## Limits\n\nA bound.\n", [
        { kind: "symbol", path: "src/b.ts", symbol: "poolFor" },
        { kind: "lines", path: "src/a.ts", lines: [1, 2] },
      ]),
    );
    expect(sections.map((s) => [s.index, s.heading])).toEqual([
      [0, null],
      [1, "Queue"],
      [2, "Limits"],
    ]);
    expect(sections[0].text).toBe("Intro prose.\n\nMore intro.");
    expect(sections[1].referencePaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(sections[1].referenceSymbols).toEqual(["poolFor"]);
  });

  it("carries the forest parent and every bound CrossLink id on each section", () => {
    const body = [
      'Intro <CrossLink id="01KA" page="Agent model compatibility" /> prose.',
      "",
      "## Links",
      "",
      `See <CrossLink id='01KB' /> and <CrossLink id={"01KC"} page="y" />, again <CrossLink id="01KA" page="x" />,`,
      'and an unbound <CrossLink page="z" />.',
      "",
    ].join("\n");
    const sections = pageSections(page("linked", body, [], { parent: "pg_root" }));
    expect(sections.map((s) => s.heading)).toEqual([null, "Links"]);
    for (const s of sections) {
      expect(s.parentId).toBe("pg_root");
      expect(s.links).toEqual(["01KA", "01KB", "01KC"]);
    }
  });

  it("gives a root Page with no CrossLinks no parent and no links", () => {
    const [only] = pageSections(page("root", "Plain prose.\n"));
    expect(only.parentId).toBeNull();
    expect(only.links).toEqual([]);
  });
});

describe("pageSections links", () => {
  // Links are a Page property every section carries; the prose gives it one.
  const linksOf = (body: string) =>
    pageSections(page("links", `Related pages.\n\n${body}`))[0]?.links;

  it("reads every quoting form once, sorted, and skips unbound links", () => {
    expect(
      linksOf(
        [
          '<CrossLink id="01KYY74C0H768G42C9Z747NKJN" page="Agent model compatibility" />',
          "<CrossLink id='B' />",
          '<CrossLink page="x" id={ "A" } />',
          '<CrossLink id="01KYY74C0H768G42C9Z747NKJN" />',
          '<CrossLink page="unbound" />',
          "<CrossLink>",
        ].join("\n"),
      ),
    ).toEqual(["01KYY74C0H768G42C9Z747NKJN", "A", "B"]);
  });

  it("does not count example markup in code as a link, as every graph consumer reads it", () => {
    expect(
      linksOf(
        [
          'Real: <CrossLink id="REAL" page="Real" />',
          "",
          "```mdx",
          '<CrossLink id="FENCED" page="Example" />',
          "```",
          "",
          'Inline: `<CrossLink id="INLINE" />`',
        ].join("\n"),
      ),
    ).toEqual(["REAL"]);
  });
});

describe("wikiCandidates", () => {
  const sections = [
    section("capacity", "The pool bounds concurrent invocations; a waiter queues while the pool is full.", {
      title: "Agent capacity pool",
      referencePaths: ["src/capacity.ts"],
      referenceSymbols: ["poolFor"],
    }),
    section("capacity", "Cancellation removes a waiter.", {
      title: "Agent capacity pool",
      heading: "Cancellation",
      index: 1,
      referencePaths: ["src/capacity.ts"],
    }),
    section("resolve", "The resolver wraps the agent in the pool.", {
      referencePaths: ["src/capacity.ts", "src/resolve.ts"],
    }),
    section("unrelated", "Mermaid diagrams render client side.", { referencePaths: ["src/mermaid.ts"] }),
  ];

  it("returns only sections sharing a term, best lexical match first", () => {
    const { candidates, retrieval } = wikiCandidates(sections, "How is the pool bounded when full?");
    // The second capacity section says nothing about pools, but its Page title does.
    expect(candidates.map((c) => c.id)).toEqual(["wiki:capacity#0", "wiki:capacity#1", "wiki:resolve#0"]);
    expect(retrieval).toEqual({ strategy: "wiki-lexical", scanned: 4, cap: 48 });
  });

  it("scores the page, proximity, symbol, test and change signals in the open", () => {
    const { candidates } = wikiCandidates(sections, "Does `poolFor` bound the pool?", {
      changedPaths: ["src/resolve.ts"],
    });
    const top = candidates.find((c) => c.id === "wiki:capacity#0")!;
    const sibling = candidates.find((c) => c.id === "wiki:capacity#1")!;
    const neighbour = candidates.find((c) => c.id === "wiki:resolve#0")!;
    expect(top.signals.symbol).toBe(1);
    expect(top.signals.proximity).toBe(1);
    // Terms poolfor, bound and pool appear in 0, 1 and 3 of the 4 sections.
    const [poolFor, bound, pool] = [5, 3, 2].map(Math.log);
    const total = poolFor + bound + pool;
    // The sibling's own prose matches nothing and its labels only "pool", but
    // its Page covers "bound" too: `page` is the share over the whole Page.
    expect(sibling.signals.query).toBe(0);
    expect(sibling.signals.title).toBeCloseTo(pool / total, 9);
    expect(sibling.signals.page).toBeCloseTo((bound + pool) / total, 9);
    expect(sibling.signals.page).toBe(top.signals.page);
    expect(sibling.signals.proximity).toBe(1);
    expect(neighbour.signals.page).toBeCloseTo(pool / total, 9);
    expect(neighbour.signals.proximity).toBe(0.5);
    expect(neighbour.signals.change).toBe(0.5);
    expect(top.signals.test).toBe(0);
    expect(top.summary).toBe("Agent capacity pool");
  });

  it("counts test files among a Page's cited files, under either separator", () => {
    const { candidates } = wikiCandidates(
      [
        section("tested", "The pool is covered.", {
          referencePaths: ["src/a.test.ts", "e2e\\x.spec.ts", "src\\__tests__\\helper.ts", "src/contest.ts"],
        }),
      ],
      "pool",
    );
    // contest.ts names no test: neither a test directory nor a .test/.spec suffix.
    expect(candidates[0].signals.test).toBe(0.75);
  });

  it("weights each term by its rarity across sections", () => {
    const rarity = [
      section("a-common", "The widget renders.", { title: "Alpha" }),
      section("b-rare", "The sprocket turns.", { title: "Beta" }),
      section("c-common", "Another widget.", { title: "Gamma" }),
      section("d-common", "A widget again.", { title: "Delta" }),
    ];
    const { candidates } = wikiCandidates(rarity, "widget sprocket");
    // Unweighted, a-common and b-rare would tie at 0.5 and the id would put
    // a-common first. "widget" is in three of four sections, "sprocket" in one.
    const [common, rare] = [Math.log(1 + 4 / 4), Math.log(1 + 4 / 2)];
    expect(candidates.map((c) => c.id)).toEqual([
      "wiki:b-rare#0",
      "wiki:a-common#0",
      "wiki:c-common#0",
      "wiki:d-common#0",
    ]);
    expect(candidates[0].signals.query).toBeCloseTo(rare / (common + rare), 9);
    expect(candidates[1].signals.query).toBeCloseTo(common / (common + rare), 9);
  });

  it("caps what it returns", () => {
    const { candidates, retrieval } = wikiCandidates(sections, "pool", { cap: 1 });
    expect(candidates).toHaveLength(1);
    expect(retrieval.cap).toBe(1);
  });
});

describe("loadWikiSections", () => {
  let root: string;

  beforeEach(async () => {
    root = await scratchDir("wiki-sections-");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function pageSource(id: string, title: string, lead: string): string {
    return [
      "---",
      `id: ${id}`,
      `title: ${title}`,
      "type: flow",
      `generated_at_sha: ${"0".repeat(40)}`,
      "references: []",
      "---",
      "",
      lead,
      "",
      "## Limits",
      "",
      "A bound.",
      "",
    ].join("\n");
  }

  const PAGES: [string, string][] = [
    ["alpha", pageSource("pg_alpha", "Alpha", "Alpha queues waiters.")],
    ["beta", pageSource("pg_beta", "Beta", "Beta releases slots.")],
  ];

  /** Write `pages` in the given order, optionally CRLF, with the given mtime. */
  async function writeWiki(
    name: string,
    pages: readonly [string, string][],
    opts: { crlf?: boolean; mtime?: Date } = {},
  ): Promise<string> {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    for (const [slug, source] of pages) {
      const file = join(dir, `${slug}.mdx`);
      await writeFile(file, opts.crlf ? source.replace(/\n/g, "\r\n") : source, "utf8");
      if (opts.mtime) await utimes(file, opts.mtime, opts.mtime);
    }
    return dir;
  }

  it("digests content alone: line endings and mtimes do not move it", async () => {
    const linux = await loadWikiSections(await writeWiki("linux", PAGES));
    const windows = await loadWikiSections(
      await writeWiki("windows", PAGES, { crlf: true, mtime: new Date("2001-02-03T04:05:06Z") }),
    );
    expect(linux.sections.map((s) => sectionId(s))).toEqual([
      "wiki:alpha#0",
      "wiki:alpha#1",
      "wiki:beta#0",
      "wiki:beta#1",
    ]);
    expect(windows.wikiDigest).toBe(linux.wikiDigest);
    expect(windows.sections).toEqual(linux.sections);
  });

  it("takes Pages in slug order, whatever order the listing returns them in", () => {
    // Write order cannot test this: NTFS and ext4 list a directory in their
    // own order. The Pages are reversed here instead.
    const loaded = PAGES.map(([slug, source]) => page(slug, source));
    const listed = wikiSections(loaded);
    const reversed = wikiSections([...loaded].reverse());
    expect(reversed.sections.map((s) => sectionId(s))).toEqual(listed.sections.map((s) => sectionId(s)));
    expect(reversed.wikiDigest).toBe(listed.wikiDigest);
  });

  it("moves the digest when any Page's prose changes", async () => {
    const before = await loadWikiSections(await writeWiki("before", PAGES));
    const after = await loadWikiSections(
      await writeWiki("after", [PAGES[0], ["beta", PAGES[1][1].replace("releases", "frees")]]),
    );
    expect(after.wikiDigest).not.toBe(before.wikiDigest);
  });
});
