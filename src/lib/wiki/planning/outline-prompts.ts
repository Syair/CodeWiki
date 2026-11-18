import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import { DEFAULT_PAGE_BUDGET, MAX_PROPOSED_TITLE_CHARS } from "./planning-contract";
import { jsonOutputDiscipline, retryBlock } from "@/lib/agents/output-contract";
import type { PageSummary } from "@/lib/wiki/store/read";
import { TITLE_RULE_PROMPT } from "@/lib/wiki/page/title-rule";

/**
 * Build the Survey prompt — the first agent invocation in the outline pass.
 * The agent reads the codebase and writes plain markdown describing what it
 * found. Output is committed to `.codewiki/.survey.md` so future runs (and
 * the user) can see what the agent thought.
 *
 * On regen, `previousSurvey` is passed so the agent can focus on what changed
 * instead of re-describing the codebase from scratch.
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
- Any \`docs/\` tree, especially architecture decision records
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
 * is constrained to propose ONLY new pages — existing pages
 * never appear in the proposed set; they flow through the regen branch as
 * locked context.
 *
 * `validationErrors` is set on the one validation retry — the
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


  return `You are proposing a wiki page graph for a CodeWiki documentation site. Below is the Survey markdown you (or a sibling agent) just wrote for this codebase.

## Survey

${input.survey}

${existingBlock}

## Your task

Discover **up to ${DEFAULT_PAGE_BUDGET} genuinely new wiki pages**, biased toward **Flows**. Existing
Pages already cover the obvious structure: propose only concepts that emerged
from changed code, new cross-cutting behavior, or a meaningful seam the current
wiki does not own. It is valid to return an empty \`pages\` array when nothing new
is warranted.

**Hard constraint**: cap Module pages at **10**. Module pages are 1:1 with directories and easy to over-enumerate; pick the directories that matter.

The ${PAGE_TYPES.length} page types are: ${PAGE_TYPES.map((t) => `\`${t}\``).join(", ")}.

For each proposed page emit:

- **title** — short and descriptive: at most ${MAX_PROPOSED_TITLE_CHARS} chars, ideally under 60. Sentence case. ${TITLE_RULE_PROMPT}
- **type** — one of: ${PAGE_TYPES.join(" | ")}.
- **purpose** — one-paragraph description of what the page should cover and why it matters. Written for a human reviewer who'll decide whether to keep/skip this page.
- **topic** — the natural-language description that will be fed verbatim into the per-page generation prompt as the topic. Should be a complete instruction (e.g. "Document how the request middleware chain composes — how each middleware wraps the next handler, what context it adds, and when it short-circuits.").
- **candidate_references** — advisory list of code references the page is likely to cite. Each entry is one of:
  - \`{ "kind": "symbol", "path": "src/...", "symbol": "..." }\`
  - \`{ "kind": "lines", "path": "...", "lines": [start, end] }\`
  - \`{ "kind": "file", "path": "..." }\`

\`candidate_references\` is a hint to the human reviewer; per-page generation will discover the authoritative references when each page is actually written.

- **features** — optional. When the wiki context above lists \`features\`, the ids of the Features this page documents, copied from that list. A Feature with an entry in \`pagesToWrite\` is waiting for exactly such a page, and it is a good one to propose. Use only ids that are listed, and omit the field when the page documents none of them. Never propose a page a Feature already links in \`pages\`.

${jsonOutputDiscipline(`{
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
}`, "Strings with quotes must be properly escaped.")}${retryBlock(input.validationErrors)}`;
}
