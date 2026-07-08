import { ALLOWED_COMPONENT_NAMES } from "@/components/mdx";
import { PAGE_TYPES, type PageType } from "./schema";
import { TITLE_RULE_PROMPT } from "./title-rule";

/** A page that already exists in the wiki, for cross-link/dedup context. */
export type ExistingPage = { title: string; type: PageType };

export type PagePromptInput = {
  /** Natural-language description of what the page should document. */
  topic: string;
  /** Optional page type hint; the Agent picks if omitted. */
  type?: PageType;
  /** Git sha to stamp into the frontmatter. */
  generatedAtSha: string;
  /** ISO-8601 timestamp for `generated_at`. */
  generatedAt: string;
  /** Agent id (e.g. "claude") to stamp into the frontmatter. */
  agentId: string;
  /** Agent version string, if known. */
  agentVersion?: string | null;
  /**
   * Pages already in this wiki (COD: content consolidation). Listed so the
   * agent cross-links to them rather than re-documenting their subject. Omit
   * or pass an empty list for the first page in a fresh wiki.
   */
  existingPages?: ExistingPage[];
};

/** At most this many existing titles go into the prompt — keep it token-cheap. */
const MAX_EXISTING_PAGES = 100;

/** Render the "pages that already exist — cross-link, don't duplicate" block. */
function existingPagesSection(pages: ExistingPage[]): string {
  if (pages.length === 0) return "";
  const shown = pages.slice(0, MAX_EXISTING_PAGES);
  const lines = shown
    .map((p) => `- ${p.title} *(${p.type})*`)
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

/** Frontmatter stamps shared by both prompt builders. */
type FrontmatterStampInput = {
  generatedAtSha: string;
  generatedAt: string;
  agentId: string;
  agentVersion?: string | null;
};

/** The "## Frontmatter shape (required)" block — identical in both prompts. */
function frontmatterShapeSection(input: FrontmatterStampInput): string {
  return `## Frontmatter shape (required)

\`\`\`yaml
---
title: <topic noun phrase, sentence case, under ~50 chars — see Title rule>
type: <one of: ${PAGE_TYPES.join(" | ")}>
generated_at_sha: "${input.generatedAtSha}"
generated_at: "${input.generatedAt}"
generated_by:
  agent_id: "${input.agentId}"
  version: ${input.agentVersion ? JSON.stringify(input.agentVersion) : "null"}
references:
  - kind: symbol
    path: src/some/file.ts
    symbol: someFunction
  - kind: lines
    path: prisma/schema.prisma
    lines: [10, 40]
  - kind: file
    path: README.md
capabilities: # any page citing reusable functions; preserve existing (ADR-0025, ADR-0026)
  - path: src/some/file.ts
    symbol: someFunction
    purpose: what it does, in the words someone searching for it would type
    status: exported
---
\`\`\`

The \`references\` list MUST include every symbol/file the page cites. Each entry is one of:
- \`{ kind: symbol, path, symbol }\` — a named function/class/type in a file (preferred)
- \`{ kind: lines, path, lines: [start, end] }\` — fallback when there is no enclosing symbol (config blocks, top-level constants)
- \`{ kind: file, path }\` — file-level reference, used by Module pages`;
}

/** The "components you may use" rules — identical in both prompts. */
function componentRulesSection(): string {
  const allowedList = ALLOWED_COMPONENT_NAMES.map((n) => `\`${n}\``).join(", ");
  return `## Body — components you may use

You may use **only** these components: ${allowedList}.

Markdown prose (headings, paragraphs, lists, links, inline code, emphasis) is always allowed. **Do not use any other JSX components.** Do not invent components. Do not use raw HTML.

**Critical — PascalCase type names in prose:** MDX parses any \`<Identifier>\` that starts with a capital letter as a JSX element, *even inside prose*. So if you write \`The function returns a <ChildProcess> handle\`, MDX will try to render \`<ChildProcess>\` as a component and validation will reject it.

**The rule:** every TypeScript type, class, or enum name in prose MUST be wrapped in backticks. Write \`\\\`ChildProcess\\\`\` (correct) or \`\\\`Map<K, V>\\\`\` (correct), never \`<ChildProcess>\` or \`<Map>\`. The same goes for React types like \`\\\`ReactNode\\\`\`, \`\\\`FC<Props>\\\`\`, and DOM types like \`\\\`HTMLElement\\\`\`.

Component references in this prompt (e.g. \`<Citation>\`, \`<StepList>\`) are the *only* PascalCase-tag-style names that may appear unwrapped in prose, and only because they are real components.

### Component reference

${COMPONENT_REFERENCE}`;
}

const COMPONENT_REFERENCE = `
| Component | Form |
| --- | --- |
| Citation | \`<Citation path="src/x.ts" symbol="foo" />\` |
| CrossLink | \`<CrossLink page="Other Page Title" />\` |
| Mermaid | \`<Mermaid chart={\\\`sequenceDiagram\\n  A->>B: msg\\\`} />\` — pass the chart as a JSX expression with a **template literal** (backticks). Do NOT use a double-quoted string with literal newlines inside the attribute. |
| Note | \`<Note type="info|warning|tip|danger" title="...">prose</Note>\` |
| StepList / Step | \`<StepList><Step number={1} title="...">prose</Step></StepList>\` |
| Screenshot / ScreenshotAnnotation | \`<Screenshot src="/img.png" alt="..."><ScreenshotAnnotation x={50} y={30} marker="1" label="..." /></Screenshot>\` |
| CodeEmbed | \`<CodeEmbed path="src/x.ts" symbol="foo">{\\\`const x = 1;\\\`}</CodeEmbed>\` (source as JSX expression child) |
| Tabs / Tab | \`<Tabs><Tab id="a" label="A">...</Tab><Tab id="b" label="B">...</Tab></Tabs>\` |
`.trim();

/**
 * Build the prompt for generating one wiki page. Agent-neutral per ADR-0007 —
 * this exact string is used regardless of which Agent the user picked.
 */
export function buildPagePrompt(input: PagePromptInput): string {
  const typeHint = input.type
    ? `The page type is **${input.type}**.`
    : `Pick the most appropriate type from: ${PAGE_TYPES.join(", ")}.`;

  return `You are generating one page of a CodeWiki wiki — a Notion-style documentation layer for a codebase. The reader is a software engineer who wants to retain the mental model of a codebase that's increasingly being written by AI agents.

## Your task

Document this topic by reading the codebase in your current working directory:

> ${input.topic}

${typeHint}

## Output discipline (strict)

Respond with **ONLY a single MDX document**. No prose before. No prose after. No "Here is your page:" preamble. No closing remarks. Just the MDX, starting with the YAML frontmatter delimiter \`---\`.

Wrap the entire response in a single fenced code block like:

\`\`\`mdx
---
title: ...
---

prose and components here
\`\`\`

## Title rule (strict)

${TITLE_RULE_PROMPT} Keep it under ~50 characters.

${frontmatterShapeSection(input)}

## Capabilities — the reuse surface

If this page cites **reusable functions**, ALSO fill in the \`capabilities:\`
frontmatter list (shown in the shape above) with one entry per such function —
**regardless of the page's type**. These are the functions another agent could
reuse instead of rewriting. Rules:

- Include every **exported** function/class this page cites (\`status: exported\`),
  PLUS any internal function general-purpose enough that the right fix for a
  duplicate elsewhere would be "export this one and call it" (\`status: internal\`).
- SKIP functions welded to local state, UI glue, or one call site — a
  capability is something another module could *legitimately* call.
- Write \`purpose\` in **searcher's terms** — the words someone *looking for*
  this behavior would type ("sum the total price of items in a cart"), never
  implementer's terms ("reduces the line-item array"). Prefer common verbs and
  nouns; include the obvious synonyms.
- \`path\`/\`symbol\` must name a real, inspected symbol — same discipline as
  \`references\`.

A page that cites no reusable functions — a pure overview, a glossary, a config
file — omits \`capabilities\` entirely.

${componentRulesSection()}

## Content guidance

- **Readability — break up walls of text.** Keep paragraphs to 2–4 sentences. When a section runs long, split it with \`##\`/\`###\` subheadings instead of one dense block. **Bold** the key file, symbol, and concept names a reader scans for. Pull important caveats into a \`<Note type="warning|info">\`. Reach for a \`<Mermaid>\` diagram whenever the relationship between parts is structural rather than something you describe in a long sentence.
- Cite specific symbols by name with \`<Citation>\` whenever the code is named. Reserve \`lines\` fallback for non-symbolic refs.
- Use \`<Mermaid>\` for sequence diagrams, state machines, flowcharts, ER diagrams — whenever the topic is structurally visual. **Always** pass the chart via a JSX expression with a template literal: \`<Mermaid chart={\\\`sequenceDiagram\\n  ...\\\`} />\`. Never use a double-quoted attribute with embedded newlines (\`chart="..."\` with a real newline inside) — MDX parses that inconsistently and the diagram will fail to render.
- For step-by-step user-facing walkthroughs, use \`<StepList>\` + \`<Step>\`. For UI screenshots use \`<Screenshot>\` with \`<ScreenshotAnnotation>\` children pointing at specific UI elements.
- Cross-link to other wiki pages by their *title* via \`<CrossLink page="Title" />\`.
- For a Module page, keep the body thin — list exports and link out to Flows.
- For a Flow page, lead with a one-paragraph summary, then a sequence diagram if applicable, then narrative.
- For an Overview page, open with a one-sentence definition of the subsystem, then 2–4 *short* paragraphs (or a few \`###\` subheadings) covering its main moving parts — never one continuous essay. Add a \`<Mermaid>\` of how the parts relate when it clarifies, and close with the "In this section" index of child pages.
- Aim for the page a careful developer would naturally navigate to. Don't pad with filler.

${existingPagesSection(input.existingPages ?? [])}

## Source of truth

You are in the codebase directory. Use your file-reading tools to find what's actually in the code. Do not invent file paths or symbol names. Every entry in \`references\` must correspond to a real file/symbol you actually inspected.

Respond now with the fenced MDX block.`;
}

export type ReformatPromptInput = FrontmatterStampInput & {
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
 * same as generation (ADR-0007).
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
- Restore the YAML frontmatter to the required shape below. Reuse the existing \`title\`/\`type\`/\`references\` values where they are still present and sensible; reconstruct \`references\` from the page's citations where they were lost. Use the \`generated_at_sha\`/\`generated_at\`/\`generated_by\` stamps given in the shape below.
- Replace any disallowed or mangled JSX with the allowed components — or plain markdown when no component fits.
- Fix broken component syntax (unclosed tags, bad attributes) rather than deleting the content inside.
- Restore links: page→page links must be \`<CrossLink page="Exact Title" />\` (see the existing-pages list for exact titles); code citations must be \`<Citation path="..." symbol="..." />\`.
- You are in the codebase directory — verify cited paths and symbols actually exist when reconstructing \`references\`.

## Output discipline (strict)

Respond with **ONLY a single MDX document**. No prose before. No prose after. No "Here is your page:" preamble. No closing remarks. Just the MDX, starting with the YAML frontmatter delimiter \`---\`.

Wrap the entire response in a single fenced code block like:

\`\`\`mdx
---
title: ...
---

prose and components here
\`\`\`

${frontmatterShapeSection(input)}

${componentRulesSection()}

${errorSection}

${existingPagesSection(input.existingPages ?? [])}

## The page's current (broken) source

\`\`\`\`mdx
${input.brokenSource}
\`\`\`\`

Respond now with the fenced MDX block containing the repaired page.`;
}
