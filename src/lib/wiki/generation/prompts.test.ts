import { describe, it, expect } from "vitest";
import {
  buildPagePrompt,
  buildPageRetryPrompt,
  buildReformatPrompt,
  groupedResponseContract,
} from "./prompts";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";

const base = {
  topic: "How the multi-project switcher persists state",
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
    expect(p).toContain("````mdx");
    expect(p).toContain("triple-backtick code examples remain inside");
    expect(p).toContain(
      "Inspect the final substantive line, ignoring closing component tags. It must not be a heading or end with a colon.",
    );
    expect(p).toContain(
      "Complete the introduced explanation/list, or rewrite it as a closed sentence.",
    );
  });
});

describe("buildPageRetryPrompt", () => {
  it("feeds back the rejected MDX and asks for a localized repair", () => {
    const rejectedSource = "---\ntitle: Retry logic\n---\n\nThe route does more work:";
    const p = buildPageRetryPrompt({
      firstPrompt: buildPagePrompt(base),
      errors: ["Page content ends with a trailing colon."],
      rejectedSource,
    });

    expect(p).toContain(rejectedSource);
    expect(p).toContain("Page content ends with a trailing colon.");
    expect(p).toContain("Make only the smallest edits needed");
    expect(p).toContain("Preserve all valid content");
    expect(p).toContain("Do not return the same trailing-colon ending");
    expect(p).not.toContain(base.topic);
    expect(p).not.toContain("Document this topic");
    expect(p).not.toContain("Regenerate the page, fixing the errors");
  });
});

describe("buildReformatPrompt", () => {
  const rbase = {
    brokenSource: "---\ntitle: X\n---\n\n<Bad>keep this prose</Bad>\n",
    errors: ['Disallowed component "<Bad>".'],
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
    // Code-owned fields are not asked for.
    expect(p).not.toContain("generated_at_sha:");
    expect(p).toContain("Do NOT write `references`");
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
    expect(p).toContain("````mdx");
  });
});

/**
 * The output-discipline block is one section builder shared by generation and
 * reformat, and its wording is a contract: `extractMdx` and the completeness
 * check parse exactly this shape, and the grouped prompts override it by name.
 * Pinning the emitted bytes here is what makes de-duplicating it safe — a change
 * that fails this test is a change to what every Agent is told.
 */
describe("output discipline", () => {
  const BLOCK = `## Output discipline (strict)

Respond with **ONLY a single MDX document followed by the required completion marker**. No prose before. No other prose after. No "Here is your page:" preamble. No closing remarks. Start the MDX with the YAML frontmatter delimiter \`---\`.

Wrap the entire response in a single **four-backtick** fenced code block. The outer fence must use four backticks so ordinary triple-backtick code examples remain inside the MDX document:

\`\`\`\`mdx
---
title: ...
---

prose and components here
\`\`\`\`

${CODEWIKI_PAGE_COMPLETE}

After the closing MDX fence, write this exact transport marker as the final line:

${CODEWIKI_PAGE_COMPLETE}

The marker is not part of the MDX page. CodeWiki strips it before validation and storage. Missing or misplaced markers are treated as incomplete output.`;

  it("is emitted verbatim by the generation prompt", () => {
    expect(buildPagePrompt(base)).toContain(BLOCK);
  });

  it("is emitted verbatim by the reformat prompt", () => {
    expect(
      buildReformatPrompt({
        ...base,
        brokenSource: "---\ntitle: X\n---\n\nbody\n",
        errors: [],
      }),
    ).toContain(BLOCK);
  });
});

/**
 * The grouped-response contract, pinned for the same reason: the manifest and
 * the per-entry delimiters are what `grouped-generation` and `refresh-proposal`
 * parse, so a group whose members stop being separable silently applies one
 * Page's output to another.
 */
describe("groupedResponseContract", () => {
  it("numbers the rules from three and joins members with a rule", () => {
    expect(
      groupedResponseContract({
        lead: "Do two things at once.",
        manifest: '{"pages":[{"slug":"a"}]}',
        entryQualifier: ", in manifest order",
        entryShape: `   <TAG id="ID">
   ...
   </TAG>`,
        rules: ["First extra rule.", "Second extra rule."],
        framing: "Each member below carries its own instruction.",
        sections: ["## a\n\nfirst", "## b\n\nsecond"],
      }),
    ).toBe(`Do two things at once.

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`{"pages":[{"slug":"a"}]}\`.
2. Then emit one independently extractable section per manifest entry, in manifest order:
   <TAG id="ID">
   ...
   </TAG>
3. First extra rule.
4. Second extra rule.

Each member below carries its own instruction.

## a

first

---

## b

second`);
  });
});

describe("the State charts a Feature is waiting for", () => {
  it("asks for each chart under the id CodeWiki chose, and only when one is waited for", () => {
    const asked = buildPagePrompt({
      ...base,
      stateChartRequests: [{ chartId: "switch-project", task: "Switching to another project" }],
    });
    expect(asked).toContain("## State charts the Feature map is waiting for");
    expect(asked).toContain("- id `switch-project`: Switching to another project");
    // Asked for, never required: a chart the source does not show is left out.
    expect(asked).toContain("leave a chart out when the source does not show its behaviour");

    expect(buildPagePrompt(base)).not.toContain("the Feature map is waiting for");
    expect(buildPagePrompt({ ...base, stateChartRequests: [] })).not.toContain("the Feature map is waiting for");
  });
});
