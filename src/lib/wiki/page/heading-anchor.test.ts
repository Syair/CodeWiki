import { describe, expect, it } from "vitest";
import { extractH2Headings } from "@/lib/wiki/store/read";
import { headingSlug } from "./heading-anchor";

describe("headingSlug", () => {
  it("slugifies a plain heading", () => {
    expect(headingSlug("How generation works")).toBe("how-generation-works");
  });

  it("agrees between the markdown heading and its rendered text", () => {
    // This is the whole point. The rail slugs the markdown source; the `<h2>`
    // slugs its own text content. If the two disagreed, every TOC link with any
    // inline formatting in its heading would point at nothing.
    const markdown = "The `wikiDir` contract, **restated**";
    const rendered = "The wikiDir contract, restated";

    expect(headingSlug(markdown)).toBe(headingSlug(rendered));
  });

  it("keeps the words out of a link and drops the target", () => {
    expect(headingSlug("See [the note](docs/notes/0023.md)")).toBe("see-the-note");
  });

  it("collapses punctuation runs rather than emitting them", () => {
    expect(headingSlug("Drift: stale, broken — and unknown?")).toBe(
      "drift-stale-broken-and-unknown",
    );
  });

  it("keeps non-ASCII words instead of erasing the heading", () => {
    // A wiki documents whatever the codebase is written in; slugging by
    // `[a-z0-9]` would turn a whole heading into an empty id.
    expect(headingSlug("生成流程")).toBe("生成流程");
  });

  it("never returns an empty id", () => {
    expect(headingSlug("???")).toBe("section");
    expect(headingSlug("")).toBe("section");
  });
});

describe("headingSlug over inline markup", () => {
  it("does not eat an underscore inside an identifier as emphasis", () => {
    expect(headingSlug("`generated_at_sha` and drift")).toBe("generated-at-sha-and-drift");
    expect(headingSlug("generated_at_sha and drift")).toBe("generated-at-sha-and-drift");
    // A word-boundary underscore still delimits emphasis.
    expect(headingSlug("_Why_ it drifts")).toBe("why-it-drifts");
  });
});

describe("heading ids across the whole rail", () => {
  it("gives every extracted heading a usable fragment", () => {
    const source = [
      "---",
      "title: Example",
      "---",
      "",
      "## How it works",
      "",
      "## The `wikiDir` contract",
      "",
      "```md",
      "## Not a heading, this is inside a fence",
      "```",
      "",
      "## Drift: stale, broken",
    ].join("\n");

    const slugs = extractH2Headings(source).map(headingSlug);

    expect(slugs).toEqual([
      "how-it-works",
      "the-wikidir-contract",
      "drift-stale-broken",
    ]);
  });

  it("shares validation's masked scan with CodeEmbed, Mermaid, and fenced examples", () => {
    const source = [
      "<CodeEmbed path=\"src/example.ts\">{`## Fake from a template prop",
      "## Another fake from a template prop`}</CodeEmbed>",
      "",
      "<Mermaid chart={`flowchart LR",
      "A --> B",
      "## Fake from a Mermaid chart`} />",
      "",
      "```md",
      "## Fake from a fenced example",
      "```",
      "",
      "## `only-code`",
      "## **Bold** and *emphasis* with `inline` code",
    ].join("\n");

    expect(extractH2Headings(source)).toEqual([
      "`only-code`",
      "**Bold** and *emphasis* with `inline` code",
    ]);
  });
});
