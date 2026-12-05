import { describe, it, expect } from "vitest";
import { COMPONENT_NAMES } from "@/lib/wiki/page/component-vocabulary";
import { buildAuthoringGuide, componentRulesSection } from "./authoring-guide";
import { buildPagePrompt, buildReformatPrompt } from "./prompts";
import { readPageStateCharts } from "@/lib/wiki/page/compile-core";
import { stateChartBody, stateChartPage } from "@/test/state-chart-page";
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

  it("says when to record an External or a Connection, and that a Hand-over is neither (COD-289)", () => {
    for (const text of [guide, buildAuthoringGuide("unattended")]) {
      expect(text).toContain("## Externals and Connections");
      expect(text).toContain("CODEWIKI_WORKSPACE_DIR");
      expect(text).toMatch(/webhook[\s\S]*queue[\s\S]*cron job[\s\S]*workflow in another system/);
      expect(text).toContain("a Hand-over is the user's next step");
      expect(text).toContain("edit_workspace_connection");
      expect(text).toContain("edit_workspace_external");
      expect(text).toContain("get_workspace_map");
      expect(text).toContain("marked unverified");
      // COD-291: where a Hand-over to another member's Feature is stored.
      expect(text).toContain("is stored in this Workspace's `workspace-map.json`");
    }
  });

  it("names every component a writer may produce", () => {
    for (const name of COMPONENT_NAMES) {
      expect(guide).toContain(name);
    }
  });

  it("teaches the State chart under either authority, with the rules the gate enforces", () => {
    for (const text of [guide, buildAuthoringGuide("unattended")]) {
      expect(text).toContain("### State charts");
      expect(text).toContain("<StateChart");
      expect(text).toContain("version: 1");
      expect(text).toContain("evidenceKeys");
      expect(text).toContain("An internal phase enum is not a set of user states");
      expect(text).toContain("A transition you did not verify in the source is not a transition");
      expect(text).toContain("A body that leaves one out is rejected.");
    }
  });

  it("writes a chart in the guide that the State chart gate accepts", async () => {
    // The example is what a writer copies, so it has to pass as written.
    const example = /```mdx\n(Signing in starts at [\s\S]*?)\n```/.exec(guide)?.[1];
    expect(example).toBeDefined();
    const read = await readPageStateCharts(`---\ntitle: Sign-in\ntype: flow\n---\n\n${example}\n`);
    expect(read).toMatchObject({ ok: true, charts: [{ id: "sign-in" }] });
  });

  it("tells only a caller that may update how to remove a chart", () => {
    expect(guide).toContain("`removedStateCharts`");
    expect(buildAuthoringGuide("unattended")).not.toContain("removedStateCharts");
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

  it("teaches the State chart in every spawned-Agent prompt", () => {
    expect(componentRulesSection()).toContain("### State charts");
    expect(buildPagePrompt({ topic: "X" })).toContain("### State charts");
    expect(buildReformatPrompt({ brokenSource: "---\n---\n", errors: [] })).toContain(
      "Keep every `<StateChart>` the page holds",
    );
  });

  it("shows a regeneration the charts the Page owns, each as an element the gate accepts", async () => {
    expect(buildPagePrompt({ topic: "X" })).not.toContain("State charts this Page owns");

    const owned = await readPageStateCharts(stateChartPage());
    if (!owned.ok) throw new Error(owned.errors.join("\n"));
    const prompt = buildPagePrompt({ topic: "X", ownedStateCharts: owned.charts });
    expect(prompt).toContain("## State charts this Page owns — keep them");

    // What the prompt shows is written back as it stands, so it must read as the same model.
    const shown = /keep them[\s\S]*?````mdx\n([\s\S]*?)\n````/.exec(prompt)?.[1];
    expect(shown).toBeDefined();
    const again = await readPageStateCharts(stateChartPage(stateChartBody().replace(/<StateChart[\s\S]*$/, `${shown}\n`)));
    expect(again).toEqual(owned);
  });
});
