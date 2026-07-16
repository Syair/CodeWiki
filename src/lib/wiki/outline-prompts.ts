import { PAGE_TYPES } from "./schema";
import type { PageSummary } from "./read";
import { TITLE_RULE_PROMPT } from "./title-rule";

/**
 * Build the Survey prompt — the first agent invocation in the outline pass.
 * The agent reads the codebase and writes plain markdown describing what it
 * found. Output is committed to `.codewiki/.survey.md` so future runs (and
 * the user) can see what the agent thought.
 *
 * On regen, `previousSurvey` is passed so the agent can focus on what changed
 * instead of re-describing the codebase from scratch — see ADR-0011.
 */
export function buildSurveyPrompt(input: {
  previousSurvey?: string | null;
}): string {
  const priorBlock = input.previousSurvey
    ? `## Previous survey (from a prior run — focus on what's changed since)

\`\`\`md
${input.previousSurvey}
\`\`\`

`
    : "";

  return `You are surveying a codebase for CodeWiki — a Notion-style wiki generator. Your output becomes the briefing document for a second agent that will propose a wiki page graph based on what you found.

## Your task

Read the codebase in your current working directory. Look at:

- The README, VISION, and any architecture/design docs
- The package manifest (package.json, pyproject.toml, Cargo.toml, etc.)
- Top-level source directories and their layout
- Any \`docs/\` tree, especially ADRs
- A sample of source files from each major code area — enough to understand the shape of the system, not exhaustively

Then write a markdown survey describing:

1. **What this codebase is** — one paragraph. Domain, primary purpose, target user.
2. **Major subsystems / domains** — the natural divisions of responsibility. Name them as a human reader would.
3. **Cross-cutting flows** — narratives that touch multiple subsystems (auth, request lifecycle, data pipelines, generation pipelines, etc.). These are the highest-priority page candidates.
4. **Unusual or non-obvious aspects** — anything a new contributor wouldn't derive from filenames alone (e.g. "agents are spawned as child processes, not API calls"; "the page format is intentionally locked at four types").
5. **What you DIDN'T look at** — briefly note any major area you skipped, so the next agent knows what to dig into later.

${priorBlock}## Output discipline

Respond with **ONLY the markdown survey**. No fenced code wrapper around the whole document. No preamble like "Here is the survey". No closing remarks. Start with an H1 like \`# Survey: <project name>\`.

You are in the codebase directory — use your file-reading tools. Do not invent.`;
}

/**
 * Build the Outline prompt — the second agent invocation. Given the Survey
 * markdown the prior step wrote, the agent proposes a list of new wiki pages.
 *
 * On regen, `existingPages` is the list of already-written pages. The agent
 * is constrained to propose ONLY new pages per ADR-0003 — existing pages
 * never appear in the proposed set; they flow through the regen branch as
 * locked context.
 *
 * `validationErrors` is set on the one validation retry per ADR-0011 — the
 * prior outline's complaint is appended to the prompt for the second attempt.
 */
export function buildOutlinePrompt(input: {
  survey: string;
  existingPages: PageSummary[];
  planningBrief?: string;
  validationErrors?: string[];
}): string {
  const isRegen = input.existingPages.length > 0;
  const existingBlock = isRegen
    ? `## Existing pages — DO NOT propose duplicates

The following pages already exist in this wiki. Your proposals must cover NEW topics only. If a proposed page would overlap with one of these, drop it.

${input.planningBrief ?? input.existingPages.map((p) => `- "${p.title}" (${p.type})`).join("\n")}
`
    : `## Existing pages

None — this is a fresh wiki run. Propose pages from scratch.
`;

  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `

---

Your previous attempt failed validation with these errors:

${input.validationErrors.map((e) => `- ${e}`).join("\n")}

Regenerate the JSON, fixing the errors. Respond with the fenced JSON block only.`
      : "";

  return `You are proposing a wiki page graph for a CodeWiki documentation site. Below is the Survey markdown you (or a sibling agent) just wrote for this codebase.

## Survey

${input.survey}

${existingBlock}

## Your task

Discover **up to 8 genuinely new wiki pages**, biased toward **Flows**. Existing
Pages already cover the obvious structure: propose only concepts that emerged
from changed code, new cross-cutting behavior, or a meaningful seam the current
wiki does not own. It is valid to return an empty \`pages\` array when nothing new
is warranted.

**Hard constraint**: cap Module pages at **10**. Module pages are 1:1 with directories and easy to over-enumerate; pick the directories that matter.

The four page types are: ${PAGE_TYPES.map((t) => `\`${t}\``).join(", ")}.

For each proposed page emit:

- **title** — short, descriptive, under 60 chars. Sentence case. ${TITLE_RULE_PROMPT}
- **type** — one of: ${PAGE_TYPES.join(" | ")}.
- **purpose** — one-paragraph description of what the page should cover and why it matters. Written for a human reviewer who'll decide whether to keep/skip this page.
- **topic** — the natural-language description that will be fed verbatim into the per-page generation prompt as the topic. Should be a complete instruction (e.g. "Document how the request middleware chain composes — how each middleware wraps the next handler, what context it adds, and when it short-circuits.").
- **candidate_references** — advisory list of code references the page is likely to cite. Each entry is one of:
  - \`{ "kind": "symbol", "path": "src/...", "symbol": "..." }\`
  - \`{ "kind": "lines", "path": "...", "lines": [start, end] }\`
  - \`{ "kind": "file", "path": "..." }\`

\`candidate_references\` is a hint to the human reviewer; per-page generation will discover the authoritative references when each page is actually written.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before. No prose after. No "Here is the outline:" preamble.

\`\`\`json
{
  "pages": [
    {
      "title": "Request lifecycle",
      "type": "flow",
      "purpose": "How an incoming HTTP request flows from the entry point through middleware, routing, the handler, and back. This is the central narrative of the codebase.",
      "topic": "Document how an incoming HTTP request flows through middleware, routing, the handler, and response composition. Include the order middleware runs in and what each one adds to the request context.",
      "candidate_references": [
        { "kind": "symbol", "path": "src/server.ts", "symbol": "createServer" },
        { "kind": "file", "path": "src/middleware/" }
      ]
    }
  ]
}
\`\`\`

Make sure the JSON parses. Strings with quotes must be properly escaped. No trailing commas.${retryBlock}`;
}

/** One ranked Coverage gap fed into the scoped planning prompt (COD-69). */
export type CoveragePlanTarget = {
  path: string;
  /** Import-graph degree — higher means more load-bearing. */
  degree: number;
  /** Launch tier: `unmapped` (no page cites it) or `mapped` (only an Area overview claims it). */
  tier: "unmapped" | "mapped";
};

/**
 * Build the Coverage-scoped planning prompt (COD-69, ADR-0029). Unlike the
 * whole-project outline pass, there is no Survey: the scope is an explicit,
 * server-derived set of the highest-ranked Gap-list files. The agent is asked
 * to cover that set with *coherent* Flows and Modules — not one page per file —
 * and to treat existing pages as locked context it must not duplicate.
 *
 * The output contract is identical to {@link buildOutlinePrompt} so the same
 * parse → validate → draft machinery downstream is reused unchanged.
 */
export function buildCoveragePlanPrompt(input: {
  targets: CoveragePlanTarget[];
  existingPages: PageSummary[];
  validationErrors?: string[];
}): string {
  const targetBlock = input.targets
    .map((t) => `- \`${t.path}\` (degree ${t.degree}, ${t.tier})`)
    .join("\n");

  const existingBlock =
    input.existingPages.length > 0
      ? `## Existing pages — locked context, DO NOT duplicate or modify

These pages already exist. Never propose a page that overlaps one of them, and never propose editing them — they are here only so you avoid re-documenting what is already covered.

${input.existingPages.map((p) => `- "${p.title}" (${p.type})`).join("\n")}
`
      : `## Existing pages

None yet — propose fresh pages that cover the target files below.
`;

  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `

---

Your previous attempt failed validation with these errors:

${input.validationErrors.map((e) => `- ${e}`).join("\n")}

Regenerate the JSON, fixing the errors. Respond with the fenced JSON block only.`
      : "";

  return `You are proposing new wiki pages for a CodeWiki documentation site, scoped to a specific set of **under-documented source files**. These files were selected from the live Coverage Gap list — the most load-bearing files that no authored page yet cites — and are listed most-important-first.

## Target files to cover (${input.targets.length})

${targetBlock}

${existingBlock}

## Your task

Propose a small set of **new wiki pages that collectively document the target files above**. This is NOT a request for one page per file — group related files into **coherent Flows and Modules** that a reader would actually want. Bias toward **Flows** (the cross-cutting narratives); use **Module** pages for a directory-shaped cluster of the target files. Prefer fewer, well-scoped pages over many thin ones.

Aim to cover the load-bearing (higher-degree) targets first. It is fine to leave some low-degree targets uncovered if they don't cohere into a page — the reviewer will see which targets remain.

The four page types are: ${PAGE_TYPES.map((t) => `\`${t}\``).join(", ")}. Do **not** propose \`overview\` pages — those are Area roots owned by the bootstrap partition, not the planning flow.

For each proposed page emit:

- **title** — short, descriptive, under 60 chars. Sentence case. ${TITLE_RULE_PROMPT}
- **type** — one of: ${PAGE_TYPES.filter((t) => t !== "overview").join(" | ")}.
- **purpose** — one-paragraph description of what the page covers and why it matters, for a human reviewer deciding whether to keep it.
- **topic** — the complete natural-language instruction fed verbatim into per-page generation.
- **candidate_references** — advisory list of the target files (and related code) this page will likely cite. Prefer citing the target-file paths above. Each entry is one of:
  - \`{ "kind": "symbol", "path": "src/...", "symbol": "..." }\`
  - \`{ "kind": "lines", "path": "...", "lines": [start, end] }\`
  - \`{ "kind": "file", "path": "..." }\`

\`candidate_references\` is advisory — it powers the reviewer's estimated-impact view; per-page generation discovers the authoritative references when each page is written.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before. No prose after.

\`\`\`json
{
  "pages": [
    {
      "title": "Import edge extraction",
      "type": "module",
      "purpose": "How the code-graph builder parses each source file's imports into weighted edges, and which files are excluded from the universe.",
      "topic": "Document how import edges are built from tracked source files: language detection, the exclude set, and how edge weights are assigned.",
      "candidate_references": [
        { "kind": "file", "path": "src/lib/wiki/code-graph/imports.ts" }
      ]
    }
  ]
}
\`\`\`

Make sure the JSON parses. Strings with quotes must be properly escaped. No trailing commas.${retryBlock}`;
}
