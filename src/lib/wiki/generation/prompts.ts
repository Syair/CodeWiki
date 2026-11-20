import {
  CAPABILITY_RULES,
  CONTENT_GUIDANCE,
  SELF_REVIEW_GUIDANCE,
  componentRulesSection,
} from "./authoring-guide";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import { PAGE_TYPES, type PageType } from "@/lib/wiki/page/schema";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { TITLE_RULE_PROMPT } from "@/lib/wiki/page/title-rule";

/** A page that already exists in the wiki, for cross-link/dedup context. */
export type ExistingPage = { title: string; type: PageType; purpose?: string };

type PagePromptInput = {
  /** Natural-language description of what the page should document. */
  topic: string;
  /** Optional page type hint; the Agent picks if omitted. */
  type?: PageType;
  /**
   * Pages already in this wiki (COD: content consolidation). Listed so the
   * agent cross-links to them rather than re-documenting their subject. Omit
   * or pass an empty list for the first page in a fresh wiki.
   */
  existingPages?: ExistingPage[];
  /** Approved one-line job of this Page; CodeWiki stamps it after generation. */
  purpose?: string;
  /** Bounded hierarchy-aware wiki context from the Planning Brief Module. */
  planningBrief?: string;
  sourceEvidence?: string;
  /**
   * The State charts the Page on disk holds, when this prompt regenerates a
   * Page in place. The Agent does not see the old body, and Publication
   * refuses a body that leaves one of these out, so they are shown here.
   */
  ownedStateCharts?: readonly StateChartModel[];
  /**
   * State charts a Feature this Page documents is waiting for, each under the
   * id CodeWiki chose: the id a binding looks for once the Page is published.
   */
  stateChartRequests?: readonly { chartId: string; task: string }[];
};

/**
 * The charts the Feature map is waiting for from this Page. A request, not a
 * requirement: a chart is written only where the source shows the behaviour,
 * and a Page without it is still a valid Page.
 */
function stateChartRequestsSection(requests: readonly { chartId: string; task: string }[]): string {
  if (requests.length === 0) return "";
  const lines = requests.map((request) => `- id \`${request.chartId}\`: ${request.task}`).join("\n");
  return `
## State charts the Feature map is waiting for

This Page documents a Feature whose map entry is waiting for ${requests.length === 1 ? "this State chart" : "these State charts"}. If the source you read shows the behaviour, write ${requests.length === 1 ? "it" : "each one"} as a \`<StateChart>\` in this Page, with exactly the \`id\` given: the Feature map links the chart by that id once the Page is published. Follow the State chart rules above. Write what a user can observe, never invent a state or a transition to fill the chart, and leave a chart out when the source does not show its behaviour.

${lines}
`;
}

/**
 * The charts a regenerated Page must still hold, each as the element to write
 * back. A model is static data, so its JSON is the object literal the gate
 * reads.
 */
function ownedStateChartsSection(charts: readonly StateChartModel[]): string {
  if (charts.length === 0) return "";
  const elements = charts
    .map((chart) => `<StateChart\n  model={${JSON.stringify(chart, null, 2).replace(/\n/g, "\n  ")}}\n/>`)
    .join("\n\n");
  return `
## State charts this Page owns — keep them

The Page you are regenerating holds ${charts.length === 1 ? "this State chart" : "these State charts"}. Other parts of the wiki link to ${charts.length === 1 ? "it" : "them"} by chart id, so the new body must hold ${charts.length === 1 ? "it" : "each one"}, under the same \`id\`. Change a state or a transition only where the source now shows something else, and keep the ids of the states and transitions you keep. Every \`evidenceKeys\` entry must still be the key of a \`<Citation>\` in the new body. A body that leaves a chart out is rejected.

\`\`\`\`mdx
${elements}
\`\`\`\`
`.trim();
}

/** At most this many existing titles go into the prompt — keep it token-cheap. */
const MAX_EXISTING_PAGES = 100;

function existingPagesSection(pages: ExistingPage[]): string {
  if (pages.length === 0) return "";
  const shown = pages.slice(0, MAX_EXISTING_PAGES);
  const lines = shown
    .map((p) => `- ${p.title} *(${p.type})*${p.purpose ? ` — ${p.purpose}` : ""}`)
    .join("\n");
  const more =
    pages.length > shown.length
      ? `\n\n…and ${pages.length - shown.length} more. `
      : "";
  return `
## Existing wiki pages — cross-link, don't duplicate

These pages already exist in this wiki. When this page touches a subject one of
them owns, **link to it** with \`<CrossLink page="Exact Title" />\` instead of
re-explaining it, and keep this page focused on *its own* topic. Do not produce
a page that substantially overlaps one below — defer to it.

${lines}${more}
`.trim();
}

/**
 * The "## Frontmatter shape (required)" block — identical in both prompts.
 * Only judgement-bearing fields appear: CodeWiki stamps provenance from the
 * anchor and derives `references` from the body's citations, so the
 * Agent spends no output on them and cannot get them wrong.
 */
function frontmatterShapeSection(): string {
  return `## Frontmatter shape (required)

\`\`\`yaml
---
title: <topic noun phrase, sentence case, under ~50 chars — see Title rule>
type: <one of: ${PAGE_TYPES.join(" | ")}>
capabilities: # any page citing reusable functions; preserve existing
  - path: src/some/file.ts
    symbol: someFunction
    purpose: what it does, in the words someone searching for it would type
    status: exported
---
\`\`\`

Write no other frontmatter. Do NOT write \`references\`, \`generated_at_sha\`, \`generated_at\`, \`generated_by\` or \`id\` — CodeWiki stamps provenance itself and derives \`references\` from the body's \`<Citation>\` tags. So every file or symbol the page relies on must be cited inline, as a bare tag in the prose — never inside backticks, where it renders as literal code and cites nothing (validation rejects it):

\`\`\`mdx
The handler validates input first. <Citation path="src/some/file.ts" symbol="someFunction" />
Limits come from config. <Citation path="prisma/schema.prisma" lines={[10, 40]} />
The package is described in <Citation path="README.md" />.
\`\`\`

Prefer a named function/class/type (\`symbol\`); fall back to \`lines\` only when there is no enclosing symbol (config blocks, top-level constants); cite a whole file when the file itself is the subject, e.g. what a Module page documents.`;
}

/**
 * The response framing shared by generation and reformat: one MDX document in
 * one four-backtick fence, then the completion marker. Both prompts must state
 * it identically — `extractMdx` and the completeness check parse exactly this
 * shape, and the grouped prompts override it by name ("its single-document
 * response framing"), which only works while there is one of it.
 */
function outputDisciplineSection(): string {
  return `## Output discipline (strict)

Respond with **ONLY a single MDX document followed by the required completion marker**. No prose before. No other prose after. No "Here is your page:" preamble. No closing remarks. Start the MDX with the YAML frontmatter delimiter \`---\`.

Wrap the entire response in a single **four-backtick** fenced code block. The outer fence must use four backticks so ordinary triple-backtick code examples remain inside the MDX document:

\`\`\`\`mdx
---
title: ...
---

prose and components here
\`\`\`\`

${CODEWIKI_PAGE_COMPLETE}

${completionProtocolSection()}`;
}

function completionProtocolSection(): string {
  return `After the closing MDX fence, write this exact transport marker as the final line:

${CODEWIKI_PAGE_COMPLETE}

The marker is not part of the MDX page. CodeWiki strips it before validation and storage. Missing or misplaced markers are treated as incomplete output.`;
}

// The component rules and reference table live in authoring-guide.ts (COD-65)
// — one contract text shared with the live endpoint's authoring guide.

type GroupedResponseContractInput = {
  /** Opening line: what the Agent is asked to do for the whole group. */
  lead: string;
  /** The exact manifest the response must open with, already serialized. */
  manifest: string;
  /** Appended to rule 2's sentence, e.g. `", in manifest order"`. */
  entryQualifier?: string;
  /** Rule 2's worked shape, indented as it should appear in the prompt. */
  entryShape: string;
  /** Rules 3, 4, … in order. Each may span lines; the numbering is added here. */
  rules: readonly string[];
  /** The paragraph handing control to the per-member instructions below. */
  framing: string;
  /** One block per member, joined by a horizontal rule. */
  sections: readonly string[];
};

/**
 * The grouped-response contract every batching prompt opens with: a manifest,
 * one independently extractable section per entry, then each member's own
 * single-item instruction with its response framing overridden.
 *
 * Written once because the extractors depend on it — a group whose members are
 * not separable gets one Page's edits applied to another (`grouped-generation`,
 * `refresh-proposal`), so the manifest-then-delimiters shape must not drift
 * between the passes that share those parsers. The manifest and delimiters a
 * caller passes in come from that pass's `groupedOutput` codec, the same
 * declaration its parser reads.
 */
export function groupedResponseContract(
  input: GroupedResponseContractInput,
): string {
  const numbered = input.rules
    .map((rule, index) => `${index + 3}. ${rule}`)
    .join("\n");
  return `${input.lead}

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`${input.manifest}\`.
2. Then emit one independently extractable section per manifest entry${input.entryQualifier ?? ""}:
${input.entryShape}
${numbered}

${input.framing}

${input.sections.join("\n\n---\n\n")}`;
}

/**
 * Build the prompt for generating one wiki page. Agent-neutral —
 * this exact string is used regardless of which Agent the user picked.
 */
export function buildPagePrompt(input: PagePromptInput): string {
  const typeHint = input.type
    ? `The page type is **${input.type}**.`
    : `Pick the most appropriate type from: ${PAGE_TYPES.join(", ")}.`;
  const purposeHint = input.purpose
    ? `\nThe approved purpose of this Page is:\n\n> ${input.purpose}\n\nKeep the page focused on that purpose. CodeWiki stamps it into frontmatter after validation.`
    : "";
  const planningContext = input.planningBrief
    ? `\n## Relevant wiki structure\n\nThis bounded Planning Brief describes existing Pages and their hierarchy. Cross-link rather than duplicate:\n\n\`\`\`json\n${input.planningBrief}\n\`\`\``
    : "";

  return `You are generating one page of a CodeWiki wiki — a Notion-style documentation layer for a codebase. The reader is a software engineer who wants to retain the mental model of a codebase that's increasingly being written by AI agents.

## Your task

Document this topic by reading the codebase in your current working directory:

> ${input.topic}

${typeHint}${purposeHint}

${outputDisciplineSection()}

## Title rule (strict)

${TITLE_RULE_PROMPT} Keep it under ~50 characters.

${frontmatterShapeSection()}

## Capabilities — the reuse surface

If this page cites **reusable functions**, ALSO fill in the \`capabilities:\`
frontmatter list (shown in the shape above) with one entry per such function —
**regardless of the page's type**. These are the functions another agent could
reuse instead of rewriting. Rules:

${CAPABILITY_RULES}

${componentRulesSection()}

## Content guidance

${CONTENT_GUIDANCE}

### Pre-submit self-review

${SELF_REVIEW_GUIDANCE}

${existingPagesSection(input.existingPages ?? [])}

${ownedStateChartsSection(input.ownedStateCharts ?? [])}
${stateChartRequestsSection(input.stateChartRequests ?? [])}

${planningContext}${input.sourceEvidence ? `

${input.sourceEvidence}` : ""}

## Source of truth

You are in the codebase directory. ${input.sourceEvidence ? "Inspect the supplied source excerpts first; use your file-reading tools for missing context and dependencies." : "Use your file-reading tools to find what's actually in the code."} Do not invent file paths or symbol names. Every \`<Citation>\` must point at a real file/symbol you actually inspected.

Respond now with the fenced MDX block followed by the exact completion marker.`;
}

type PageRetryPromptInput = {
  /** The complete first-attempt contract, retained as the repair constraints. */
  firstPrompt: string;
  /** Validation failures the repair must resolve. */
  errors: string[];
  /** Best extracted first attempt, when extraction found an MDX document. */
  rejectedSource: string | null;
};

/**
 * Build the single validation retry as a repair of the rejected document.
 * Keeping the prior MDX in view makes local completeness and syntax fixes
 * deterministic without inviting a second full-page rewrite.
 */
export function buildPageRetryPrompt(input: PageRetryPromptInput): string {
  const errorList = input.errors.map((error) => `- ${error}`).join("\n");
  if (!input.rejectedSource) {
    return `${input.firstPrompt}

---

## Validation retry

Your previous attempt failed validation with these errors:

${errorList}

No MDX document could be extracted from the previous response, so there is no source to repair. Produce the requested page from the original contract.

Respond with the fenced MDX block followed by the exact ${CODEWIKI_PAGE_COMPLETE} marker.`;
  }

  const trailingColonInstruction = input.errors.some((error) =>
    error.includes("trailing colon"),
  )
    ? `\n- The final substantive line must not end in a colon. Append the missing explanation/list, or rewrite that line as a semantically complete sentence ending with normal punctuation. Do not return the same trailing-colon ending.`
    : "";

  return `You are repairing one rejected CodeWiki MDX document. Do not research the topic again and do not regenerate or broadly rewrite the page.

## Repair contract

- Make only the smallest edits needed to fix the listed validation errors.
- Preserve all valid content, including the title, structure, prose, citations, and components.
- For a completeness error, finish only the incomplete heading, explanation, or list instead of rewriting unrelated sections.${trailingColonInstruction}
- Return the entire corrected MDX document, not a patch or commentary.

## Validation errors

Your previous attempt failed validation with these errors:

${errorList}

## Rejected MDX to repair

\`\`\`\`mdx
${input.rejectedSource}
\`\`\`\`

Before responding, inspect the final substantive line while ignoring closing component tags. It must be complete, must not be a heading, and must not end with a colon. Wrap the corrected page in one outer four-backtick MDX fence so triple-backtick code examples stay inside it.

Respond with only the fenced MDX block followed by the exact ${CODEWIKI_PAGE_COMPLETE} marker.`;
}

type ReformatPromptInput = {
  /** The page's current on-disk MDX, in whatever broken state it is. */
  brokenSource: string;
  /** Validation errors from the format check, verbatim. */
  errors: string[];
  /** Same cross-link/dedup context as generation. */
  existingPages?: ExistingPage[];
};

/**
 * Build the prompt for repairing a malformed page in place. Unlike
 * `buildPagePrompt`, the subject is not a topic to research — it is the
 * page's current broken source, fed back with its validation errors and an
 * explicit "preserve the content, fix the format" contract. Agent-neutral,
 * same as generation.
 */
export function buildReformatPrompt(input: ReformatPromptInput): string {
  const errorSection =
    input.errors.length > 0
      ? `## Validation errors to fix

${input.errors.map((e) => `- ${e}`).join("\n")}`
      : `## Validation errors to fix

No automated errors were captured — still normalize the page to the exact frontmatter shape and component rules below.`;

  return `You are repairing one page of a CodeWiki wiki — a Notion-style documentation layer for a codebase. The page below was edited outside CodeWiki and no longer passes validation: its formatting (frontmatter, components, links) is broken, but its **content is the source of truth**.

## Your task

Re-format the page so it passes validation again, **preserving its content**:

- Keep the title, headings, prose, and the substance of every section. Do not re-research the topic or rewrite explanations — this is a format repair, not a regeneration. Keep the existing title unless it is itself corrupted.
- Restore the YAML frontmatter to the required shape below. Reuse the existing \`title\`/\`type\`/\`capabilities\` values where they are still present and sensible. Keep every \`<Citation>\` in the body: CodeWiki derives \`references\` from them and keeps the page's existing References.
- Replace any disallowed or mangled JSX with the allowed components — or plain markdown when no component fits.
- Fix broken component syntax (unclosed tags, bad attributes) rather than deleting the content inside.
- Keep every \`<StateChart>\` the page holds, under its chart id. Repair one only as far as its validation error requires: a chart the repaired page leaves out is rejected.
- Restore links: page→page links must be \`<CrossLink page="Exact Title" />\` (see the existing-pages list for exact titles); code citations must be \`<Citation path="..." symbol="..." />\`.
- You are in the codebase directory — verify cited paths and symbols actually exist.

${outputDisciplineSection()}

${frontmatterShapeSection()}

${componentRulesSection()}

Do not add components merely for style. This is a content-preserving format repair.

${errorSection}

${existingPagesSection(input.existingPages ?? [])}

## The page's current (broken) source

\`\`\`\`mdx
${input.brokenSource}
\`\`\`\`

Before responding, verify every existing section still has complete content. Respond now with the fenced MDX block containing the repaired page, followed by the exact completion marker.`;
}
