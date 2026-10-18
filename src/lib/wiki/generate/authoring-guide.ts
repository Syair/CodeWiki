import {
  MAX_PARAGRAPH_CHARS,
  MAX_UNSECTIONED_CHARS,
} from "@/lib/wiki/render/page-structure";
import {
  mayFoldUpdateExisting,
  mayRevalidate,
  type CallerAuthority,
} from "@/lib/wiki/publish/caller-authority";

/**
 * The authoring contract, extracted from the generation prompts (ADR-0027,
 * COD-65) so the two flows that produce pages share literally one text:
 *
 *   - the spawned-Agent prompts (`prompts.ts`) compose these sections into
 *     `buildPagePrompt` / `buildReformatPrompt`;
 *   - the Live endpoint serves them to Direct authors as the
 *     `codewiki://authoring-guide` resource (and its tool mirror).
 *
 * Layering (ADR-0027): validation enforces the *hard* rules — components,
 * reference resolution, schema — because a guide can be ignored and a
 * validator can't. This text carries the *soft* rules: page-type intent
 * (Flows narrative, Modules thin), citation style, title conventions, and
 * the Capability judgment. Edit here and both flows move together.
 */

import { ALLOWED_COMPONENT_NAMES } from "@/lib/wiki/render/component-vocabulary";
import { TITLE_RULE_PROMPT } from "@/lib/wiki/links/title-rule";

const COMPONENT_REFERENCE = `
| Component | Form |
| --- | --- |
| AtAGlance | \`<AtAGlance purpose="..." inputs="..." outputs="..." guarantees="..." boundary="..." />\` |
| Citation | \`<Citation path="src/x.ts" symbol="foo" />\` |
| CrossLink | \`<CrossLink page="Other Page Title" />\` |
| DataShape | \`<DataShape name="Result" description="...">markdown field table</DataShape>\` |
| Mermaid | \`<Mermaid title="..." caption="..." chart={\\\`sequenceDiagram\\n  A->>B: msg\\\`} />\` — pass the chart as a JSX expression with a **template literal** (backticks). Do NOT use a double-quoted string with literal newlines inside the attribute. |
| Note | \`<Note type="info|warning|tip|danger" title="...">prose</Note>\` |
| StepList / Step | \`<StepList><Step number={1} title="...">prose</Step></StepList>\` |
| Screenshot / ScreenshotAnnotation | \`<Screenshot src="/img.png" alt="..." width={1200} height={750}><ScreenshotAnnotation x={50} y={30} marker="1" label="..." /></Screenshot>\` — always pass the image's real \`width\`/\`height\` in pixels so the reader's page does not jump when it loads. If you cannot read the file's dimensions, pass \`aspectRatio="16 / 10"\` instead. |
| CodeEmbed | \`<CodeEmbed path="src/x.ts" symbol="foo">{\\\`const x = 1;\\\`}</CodeEmbed>\` (source as JSX expression child) |
| Tabs / Tab | \`<Tabs><Tab id="a" label="A">...</Tab><Tab id="b" label="B">...</Tab></Tabs>\` |
| WorkedExample | \`<WorkedExample title="..." takeaway="...">markdown walkthrough</WorkedExample>\` |
`.trim();

const STRUCTURAL_COMPONENT_EXAMPLES = `
\`\`\`mdx
<AtAGlance
  purpose="Explain the request lifecycle."
  inputs="HTTP request"
  outputs="Action result"
  guarantees="Errors keep one envelope shape."
  boundary="Transport mapping only"
/>

<WorkedExample title="Rank two candidates" takeaway="Candidate A wins on new coverage.">
Input: A scores 4.2; B scores 3.8.

1. Compare new gaps.
2. Apply the stable tie-break if needed.

Output: choose A.
</WorkedExample>

<DataShape name="ActionResult" description="The client response contract.">
| Field | Type | Meaning | Example |
| --- | --- | --- | --- |
| ok | boolean | Success discriminant | true |
</DataShape>

<Mermaid
  title="Request transition"
  caption="Validation completes before persistence starts."
  chart={\`stateDiagram-v2\n  validating --> writing\`}
/>
\`\`\`
`.trim();

/** The "components you may use" rules — one text for prompts and the guide. */
export function componentRulesSection(): string {
  const allowedList = ALLOWED_COMPONENT_NAMES.map((n) => `\`${n}\``).join(", ");
  return `## Body — components you may use

You may use **only** these components: ${allowedList}.

Markdown prose (headings, paragraphs, lists, links, inline code, emphasis) is always allowed. **Do not use any other JSX components.** Do not invent components. Do not use raw HTML.

**Critical — PascalCase type names in prose:** MDX parses any \`<Identifier>\` that starts with a capital letter as a JSX element, *even inside prose*. So if you write \`The function returns a <ChildProcess> handle\`, MDX will try to render \`<ChildProcess>\` as a component and validation will reject it.

**The rule:** every TypeScript type, class, or enum name in prose MUST be wrapped in backticks. Write \`\\\`ChildProcess\\\`\` (correct) or \`\\\`Map<K, V>\\\`\` (correct), never \`<ChildProcess>\` or \`<Map>\`. The same goes for React types like \`\\\`ReactNode\\\`\`, \`\\\`FC<Props>\\\`\`, and DOM types like \`\\\`HTMLElement\\\`\`.

Component references in this prompt (e.g. \`<Citation>\`, \`<StepList>\`) are the *only* PascalCase-tag-style names that may appear unwrapped in prose, and only because they are real components.

**The reverse also holds:** never wrap a component you are *using* in backticks. The backticks in this prompt's tables only mark syntax. In your page a backticked \`<Citation path="..." />\` renders as literal code and records no Reference, and validation rejects it when its path is a real file.

### Component reference

${COMPONENT_REFERENCE}

### Structural component syntax

${STRUCTURAL_COMPONENT_EXAMPLES}`;
}

/**
 * The Capability judgment (ADR-0025/0026), neutral about where the list is
 * written — the spawned Agent authors it as frontmatter; a Direct author
 * passes it as save_page's \`capabilities\` input.
 */
export const CAPABILITY_RULES = `- Include every **exported** function/class this page cites (\`status: exported\`),
  PLUS any internal function general-purpose enough that the right fix for a
  duplicate elsewhere would be "export this one and call it" (\`status: internal\`).
- SKIP functions welded to local state, UI glue, or one call site — a
  capability is something another module could *legitimately* call.
- Write \`purpose\` in **searcher's terms** — the words someone *looking for*
  this behavior would type ("sum the total price of items in a cart"), never
  implementer's terms ("reduces the line-item array"). Prefer common verbs and
  nouns; include the obvious synonyms.
- \`path\`/\`symbol\` must name a real, inspected symbol — same discipline as
  the page's citations.

A page that cites no reusable functions — a pure overview, a glossary, a config
file — has no capabilities at all.`;

/** Content guidance — readability, citation style, per-type intent. */
export const CONTENT_GUIDANCE = `- **Readability — break up walls of text.** Keep paragraphs to 2–4 sentences (hard limit ${MAX_PARAGRAPH_CHARS} characters). Never run more than ${MAX_UNSECTIONED_CHARS} characters of prose without a \`##\` heading — both are enforced gates, and a page that exceeds either is rejected.
- **A bold run-in label is not a heading.** \`**Generation.**\` at the head of a paragraph gives the reader no anchor and no entry in the page rail; write \`## Generation\` and use **bold** only for the key file, symbol, and concept names a reader scans for *within* a section. Pull important caveats into a \`<Note type="warning|info">\`.
- **Choose components by the reader's question:**
  - Runtime sequence or state transition → \`<Mermaid>\`.
  - Ranking, scoring, selection, retry, branching, or multi-stage transformation → \`<WorkedExample>\` with concrete values.
  - Central typed object or response contract → \`<DataShape>\`, normally with Field, Type, Meaning, and Example columns.
  - Substantial Flow or Overview with clear purpose and boundaries → \`<AtAGlance>\` immediately after its opening definition.
  - Reader-facing UI → annotated \`<Screenshot>\` only when a real stable image exists.
  - Alternative representations → \`<Tabs>\`; never use Tabs for sequential steps.
- A typical page needs only 1–3 structural components. Every component must answer a distinct reader question. Never add a decorative diagram, invent a screenshot path, or use a component that repeats adjacent prose.
- Cite specific symbols by name with \`<Citation>\` whenever the code is named. Reserve \`lines\` fallback for non-symbolic refs.
- Use \`<Mermaid>\` for sequence diagrams, state machines, flowcharts, ER diagrams — whenever the topic is structurally visual. Give non-trivial diagrams a short \`title\` and a \`caption\` that states the takeaway. **Always** pass the chart via a JSX expression with a template literal: \`<Mermaid chart={\\\`sequenceDiagram\\n  ...\\\`} />\`. Never use a double-quoted attribute with embedded newlines (\`chart="..."\` with a real newline inside) — MDX parses that inconsistently and the diagram will fail to render.
- **Mermaid syntax discipline:** put one statement on each line; do not use semicolons as punctuation in sequence-message text; avoid reserved words such as \`end\` and \`loop\` as node or participant ids; quote flowchart labels that contain punctuation, parentheses, or braces; and use \`<br/>\`, not \`\\n\`, for line breaks inside flowchart labels. The final Page is parser-validated, so repair any reported Mermaid line/token instead of removing the diagram.
- For step-by-step user-facing walkthroughs, use \`<StepList>\` + \`<Step>\`. For UI screenshots use \`<Screenshot>\` with \`<ScreenshotAnnotation>\` children pointing at specific UI elements, but only when a real stable image path exists — never invent one. Use \`<Tabs>\` only for alternatives or parallel representations, never to hide sequential steps.
- Cross-link to other wiki pages by their *title* via \`<CrossLink page="Title" />\`.
- For a Module page, keep the body thin — list exports and link out to Flows.
- For a Flow page, lead with a one-paragraph summary, then a sequence diagram if applicable, then narrative.
- For an Overview page, open with a one-sentence definition of the subsystem, then give each main moving part its own \`##\` section of 2–4 *short* paragraphs — never one continuous essay. Add a \`<Mermaid>\` of how the parts relate when it clarifies, and close with the "In this section" index of child pages.
- Aim for the page a careful developer would naturally navigate to. Don't pad with filler.`;

export const SELF_REVIEW_GUIDANCE = `Before submitting, verify all of the following:
- The page answers its central question and stays inside the stated boundary.
- Every introduced section is complete; no heading is empty and no final sentence promises missing content.
- Inspect the final substantive line, ignoring closing component tags. It must not be a heading or end with a colon. Complete the introduced explanation/list, or rewrite it as a closed sentence.
- Worked examples use concrete inputs and show the resulting output or decision.
- Non-trivial diagrams have a caption that states what the reader should learn.
- Components add information rather than repeating the prose beside them.`;

/**
 * The Direct-authoring guide (ADR-0027) served over the Live endpoint. The
 * spawned-Agent framing (frontmatter shape, fenced-output discipline) is
 * deliberately absent: a Direct author submits structured fields and never
 * writes frontmatter — CodeWiki stamps identity, provenance, sha, and hashes.
 *
 * `authority` is the endpoint's. Only an endpoint whose caller may both
 * update and Revalidate an existing Page is told to: an Unattended one
 * refuses every `save_page` update and lists no `revalidate_page`
 * (ADR-0059), so its Workflow reports a duplicate or a drifted Page instead
 * of sending the Agent to a tool that would refuse it.
 */
export function buildAuthoringGuide(authority: CallerAuthority): string {
  const updates = mayFoldUpdateExisting(authority) && mayRevalidate(authority);
  const onDuplicate = updates
    ? `page (\`get_page\`) and update it (\`save_page\` with its \`id\`) instead of
   creating a near-duplicate.`
    : `page (\`get_page\`) and report it instead of creating a near-duplicate.`;
  const onDrift = updates
    ? `made Stale or Broken. If a Page's prose is still accurate, explicitly
   \`revalidate_page\` it without rewriting; otherwise repair it with
   \`save_page\` and its id.`
    : `made Stale or Broken, and report them. This endpoint runs Unattended
   (ADR-0059): \`save_page\` creates Pages but refuses every update, so
   rewriting or revalidating an existing Page is left to a direct or human
   session.`;
  return `# CodeWiki authoring guide

How to author a wiki page through the live endpoint (**Direct authoring**,
ADR-0027). You write the content; CodeWiki validates, stamps, and integrates.

## Workflow

1. **check_dedup** with your concept first. Duplicate ⇒ read the existing
   ${onDuplicate}
2. Author the MDX **body only** — no frontmatter. CodeWiki assembles the file
   and alone stamps the page id, slug, provenance, \`generated_at_sha\`, and
   drift hashes.
3. Submit via \`save_page\` \`{title, type, parentId?, body, capabilities?}\`.
   References are **derived from your \`<Citation>\` tags** — never write a
   references list. \`status: "invalid"\` carries precise errors: fix and
   resubmit. \`status: "duplicate"\` returns the existing page — ${updates ? "update" : "report"} it.
4. After editing code, run **check_drift** to find the pages your changes
   ${onDrift}

## Page types

- **flow** — cross-cutting narrative of how a behavior unfolds ("Login flow",
  "Request lifecycle"). The highest-value type: this is where the mental
  model lives.
- **overview** — what a codebase/subsystem is at a glance.
- **module** — thin reference page anchored to a directory/package: list
  exports, link to the Flows that touch this code. Navigational, not narrative.
- **glossary** — key domain terms of *this* codebase.

**Two lenses, two pages:** a Flow and a Module legitimately cite the same
code — the Flow narrates by behavior, the Module indexes by location. Keep
them separate pages that cross-link; never merge two narratives because they
share symbols.

## Title rule

${TITLE_RULE_PROMPT} Keep it under ~50 characters.

## Citation model

- Cite **symbol-anchored** whenever the code has a name:
  \`<Citation path="src/auth/login.ts" symbol="loginHandler" />\`.
- Use a line range only when no enclosing symbol exists (config blocks,
  top-level constants): \`<Citation path="prisma/schema.prisma" lines={[10, 40]} />\`.
- Whole-file citations (\`<Citation path="README.md" />\`) are for file-level
  references, typical on Module pages.
- Attributes must be string literals (and a two-number array for \`lines\`);
  one citation names a symbol **or** a range, never both.
- Every citation is validated against the current source — cite only files
  and symbols you actually inspected. Citations inside code fences are
  examples and are ignored. Write a real citation as a bare tag: one wrapped
  in inline backticks cites nothing and is rejected when its path is a real
  file.

${componentRulesSection()}

## Capabilities — the reuse surface

If the page documents **reusable functions**, pass \`capabilities\` alongside
the body — one entry per function another module could legitimately call
(ADR-0025), regardless of the page's type (ADR-0026). Rules:

${CAPABILITY_RULES}

## Content guidance

${CONTENT_GUIDANCE}

### Pre-submit self-review

${SELF_REVIEW_GUIDANCE}
`;
}
