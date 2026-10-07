import { describe, expect, it } from "vitest";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";
import {
  contentTerms,
  crossLinkIds,
  lexicalTerms,
  pageSections,
  queryTerms,
  questionIdentifiers,
  wikiCandidates,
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

describe("crossLinkIds", () => {
  it("reads every quoting form once, sorted, and skips unbound links", () => {
    expect(
      crossLinkIds(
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
    // A sibling section shares its Page's terms and Reference neighborhood.
    expect(sibling.signals.page).toBe(top.signals.page);
    expect(sibling.signals.proximity).toBe(1);
    expect(neighbour.signals.proximity).toBe(0.5);
    expect(neighbour.signals.change).toBe(0.5);
    expect(top.signals.test).toBe(0);
    expect(top.summary).toBe("Agent capacity pool");
  });

  it("caps what it returns", () => {
    const { candidates, retrieval } = wikiCandidates(sections, "pool", { cap: 1 });
    expect(candidates).toHaveLength(1);
    expect(retrieval.cap).toBe(1);
  });
});
