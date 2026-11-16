import { describe, it, expect } from "vitest";
import { AUTHORABLE_COMPONENT_NAMES } from "@/lib/wiki/page/component-vocabulary";
import { buildAuthoringGuide, componentRulesSection } from "./authoring-guide";
import { buildPagePrompt, buildReformatPrompt } from "./prompts";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";

describe("buildAuthoringGuide", () => {
  const guide = buildAuthoringGuide("direct");

  it("covers the whole contract: workflow, page types, titles, citations, components, capabilities, content", () => {
    expect(guide).toContain("## Workflow");
    expect(guide).toContain("check_dedup");
    expect(guide).toContain("check_drift");
    expect(guide).toContain("## Page types");
    expect(guide).toContain("Two lenses, two pages");
    expect(guide).toContain("## Title rule");
    expect(guide).toContain("topic noun phrase");
    expect(guide).toContain("## Citation model");
    expect(guide).toContain("## Body — components you may use");
    expect(guide).toContain("## Capabilities — the reuse surface");
    expect(guide).toContain("searcher's terms");
    expect(guide).toContain("## Content guidance");
    expect(guide).toContain("Choose components by the reader's question");
    expect(guide).toContain("| Field | Type | Meaning | Example |");
    expect(guide).toContain("decorative diagram");
    expect(guide).toContain("Pre-submit self-review");
    expect(guide).toContain("never invent one");
  });

  it("names every component a writer may produce", () => {
    for (const name of AUTHORABLE_COMPONENT_NAMES) {
      expect(guide).toContain(name);
    }
  });

  it("says nothing of a render-only component, under either authority", () => {
    expect(guide).not.toContain("StateChart");
    expect(buildAuthoringGuide("unattended")).not.toContain("StateChart");
  });

  it("teaches the Direct-authoring ownership boundary, not frontmatter authoring", () => {
    expect(guide).toContain("no frontmatter");
    expect(guide).toContain("derived from your");
    // The spawned-Agent framing must not leak into the direct guide.
    expect(guide).not.toContain("## Frontmatter shape (required)");
    expect(guide).not.toContain("fenced code block");
  });

  it("sends a direct author to the update and Revalidation tools", () => {
    expect(guide).toContain("update it (`save_page` with its `id`)");
    expect(guide).toContain("`revalidate_page` it without rewriting");
  });

  it("sends an Unattended Agent to a report, never to a tool its endpoint lacks or refuses", () => {
    const unattended = buildAuthoringGuide("unattended");
    // An Unattended endpoint lists no revalidate_page and refuses every
    // save_page update, so neither may be the advice.
    expect(unattended).not.toContain("revalidate_page");
    expect(unattended).not.toMatch(/save_page`? (with|and) its `?id/);
    expect(unattended).toContain("report it instead of creating a near-duplicate");
    expect(unattended).toContain("returns the existing page — report it.");
    expect(unattended).toContain("made Stale or Broken, and report them");
    // Only the Workflow differs: the rest of the contract is one text.
    const tail = (text: string) => text.slice(text.indexOf("## Page types"));
    expect(tail(unattended)).toBe(tail(guide));
  });

  it("fails closed: an authority it does not recognize gets the Unattended workflow", () => {
    expect(buildAuthoringGuide("bogus" as CallerAuthority)).toBe(
      buildAuthoringGuide("unattended"),
    );
  });
});

describe("one contract text for both flows", () => {
  it("the generation prompt composes from the same extracted sections", () => {
    const prompt = buildPagePrompt({
      topic: "X",
    });
    // Shared verbatim: component rules and the judgment/content texts.
    expect(prompt).toContain(componentRulesSection());
    expect(prompt).toContain("searcher's terms");
    expect(prompt).toContain("keep the body thin");
    expect(prompt).toContain("WorkedExample");
    expect(prompt).toContain("Pre-submit self-review");
  });

  it("keeps a render-only component out of every spawned-Agent prompt", () => {
    expect(componentRulesSection()).not.toContain("StateChart");
    expect(buildPagePrompt({ topic: "X" })).not.toContain("StateChart");
    expect(buildReformatPrompt({ brokenSource: "---\n---\n", errors: [] })).not.toContain(
      "StateChart",
    );
  });
});
