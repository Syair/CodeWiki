import { describe, it, expect } from "vitest";
import { buildPagePrompt, buildReformatPrompt } from "./prompts";
import { CODEWIKI_PAGE_COMPLETE } from "./page-completeness";

const base = {
  topic: "How the multi-project switcher persists state",
  generatedAtSha: "abc123",
  generatedAt: "2026-06-29T00:00:00Z",
  agentId: "claude",
} as const;

describe("buildPagePrompt", () => {
  it("carries the topic-noun title rule into the per-page generator", () => {
    const p = buildPagePrompt(base);
    // The rule that the outline path already enforced — now in the generator.
    expect(p).toContain("topic noun phrase");
    expect(p).toContain("## Title rule (strict)");
    expect(p).toContain("under ~50");
  });

  it("lists existing pages so the new page cross-links instead of duplicating", () => {
    const p = buildPagePrompt({
      ...base,
      existingPages: [
        { title: "Project registry", type: "module" },
        { title: "Boot sequence", type: "flow" },
      ],
    });
    expect(p).toContain("## Existing wiki pages — cross-link, don't duplicate");
    expect(p).toContain("- Project registry *(module)*");
    expect(p).toContain("- Boot sequence *(flow)*");
  });

  it("omits the existing-pages section for the first page in a fresh wiki", () => {
    expect(buildPagePrompt(base)).not.toContain("## Existing wiki pages");
    expect(buildPagePrompt({ ...base, existingPages: [] })).not.toContain(
      "## Existing wiki pages",
    );
  });

  it("truncates a very long existing-page list and says how many were dropped", () => {
    const many = Array.from({ length: 130 }, (_, i) => ({
      title: `Page ${i}`,
      type: "module" as const,
    }));
    const p = buildPagePrompt({ ...base, existingPages: many });
    expect(p).toContain("…and 30 more.");
    expect(p).not.toContain("- Page 100 *(module)*");
  });

  it("requires the completion marker and self-review checklist", () => {
    const p = buildPagePrompt(base);
    expect(p).toContain(CODEWIKI_PAGE_COMPLETE);
    expect(p).toContain("exact transport marker");
    expect(p).toContain("Pre-submit self-review");
  });
});

describe("buildReformatPrompt", () => {
  const rbase = {
    brokenSource: "---\ntitle: X\n---\n\n<Bad>keep this prose</Bad>\n",
    errors: ['Disallowed component "<Bad>".'],
    generatedAtSha: "abc123",
    generatedAt: "2026-06-29T00:00:00Z",
    agentId: "claude",
  };

  it("feeds back the broken source and its validation errors", () => {
    const p = buildReformatPrompt(rbase);
    expect(p).toContain("<Bad>keep this prose</Bad>");
    expect(p).toContain('- Disallowed component "<Bad>".');
  });

  it("frames the task as a content-preserving format repair", () => {
    const p = buildReformatPrompt(rbase);
    expect(p).toContain("preserving its content");
    expect(p).toContain("format repair, not a regeneration");
  });

  it("carries the same frontmatter shape and component rules as generation", () => {
    const p = buildReformatPrompt(rbase);
    expect(p).toContain("## Frontmatter shape (required)");
    expect(p).toContain('generated_at_sha: "abc123"');
    expect(p).toContain("## Body — components you may use");
  });

  it("still normalizes when no errors were captured", () => {
    const p = buildReformatPrompt({ ...rbase, errors: [] });
    expect(p).toContain("No automated errors were captured");
  });

  it("lists existing pages so repaired cross-links use exact titles", () => {
    const p = buildReformatPrompt({
      ...rbase,
      existingPages: [{ title: "Project registry", type: "module" }],
    });
    expect(p).toContain("- Project registry *(module)*");
  });

  it("requires completion without encouraging decorative reformat changes", () => {
    const p = buildReformatPrompt(rbase);
    expect(p).toContain(CODEWIKI_PAGE_COMPLETE);
    expect(p).toContain("content-preserving format repair");
    expect(p).toContain("verify every existing section still has complete content");
  });
});
