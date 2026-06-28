/**
 * Round-2 area-scoped detail outline (ADR-0022, COD-39).
 *
 * Once an Area's overview exists (Round 1), the user can deepen it: a fresh
 * outline pass **scoped to that Area's files** proposes detail pages (flows,
 * modules, APIs) that become the overview's children. Scoping needs no extra
 * bookkeeping — the overview page already cites its Area's files, so the file
 * set is recovered from the page's own `references` (`areaFilesFromReferences`).
 *
 * The agent call is injected, so the loop is unit-tested without a real CLI
 * agent (same pattern as `area-outline.ts`).
 */

import type { Agent } from "@/lib/agents";
import { OutlineSchema, type ProposedPage } from "../outline-schema";
import type { Reference } from "../schema";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "../title-rule";
import { extractJsonBlock } from "./area-outline";

const DEFAULT_FILES_LIMIT = 40;

/** Recover an Area's file set from its overview page's file citations. */
export function areaFilesFromReferences(refs: readonly Reference[]): string[] {
  const seen = new Set<string>();
  for (const r of refs) {
    if (r.path) seen.add(r.path);
  }
  return [...seen].sort();
}

export function buildAreaDetailPrompt(input: {
  areaTitle: string;
  files: string[];
  survey?: string;
  filesLimit?: number;
  validationErrors?: string[];
}): string {
  const limit = input.filesLimit ?? DEFAULT_FILES_LIMIT;
  const shown = input.files.slice(0, limit);
  const more = input.files.length - shown.length;
  const fileBlock =
    shown.map((f) => `- ${f}`).join("\n") + (more > 0 ? `\n- …and ${more} more` : "");

  const surveyBlock = input.survey
    ? `## Survey (broader context)\n\n${input.survey}\n\n`
    : "";

  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Fenced JSON block only.`
      : "";

  return `You are proposing the **detail pages** for one subsystem of a codebase, for CodeWiki. The subsystem already has an overview page titled "${input.areaTitle}". Your job is to propose the pages that live *under* it — the flows, modules, and reference pages a reader needs to understand this area in depth.

${surveyBlock}## This area: "${input.areaTitle}"

These are the source files that make up this area. Stay scoped to them — do not propose pages about other parts of the system.

${fileBlock}

## Your task

Propose **3-8 detail pages** covering this area. For each page emit:

- **title** — ${TITLE_RULE_PROMPT}
- **type** — one of \`flow\`, \`module\`, \`glossary\` (NOT \`overview\` — the overview already exists).
- **purpose** — one paragraph for a reviewer deciding whether to keep the page.
- **topic** — a complete instruction for the per-page generator (what to document and why).
- **candidate_references** — advisory list of likely citations, each \`{ "kind": "symbol"|"lines"|"file", ... }\` over the files above.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block** — no prose before or after.

\`\`\`json
{
  "pages": [
    {
      "title": "Outline pipeline",
      "type": "flow",
      "purpose": "How the survey + outline passes turn a codebase into a proposed page set.",
      "topic": "Document the outline pipeline: survey pass, outline pass, validation retry, and the review hand-off.",
      "candidate_references": [{ "kind": "file", "path": "src/lib/wiki/outline-run.ts" }]
    }
  ]
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retryBlock}`;
}

export type ProposeDetailResult =
  | { ok: true; pages: ProposedPage[] }
  | { ok: false; error: string };

/** Drive the detail-outline agent over one Area's files, with retry. */
export async function proposeAreaDetail(input: {
  areaTitle: string;
  files: string[];
  survey?: string;
  agent: Agent;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
}): Promise<ProposeDetailResult> {
  const maxAttempts = input.maxAttempts ?? 2;
  let errors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = buildAreaDetailPrompt({
      areaTitle: input.areaTitle,
      files: input.files,
      survey: input.survey,
      validationErrors: errors.length > 0 ? errors : undefined,
    });
    const res = await input.agent.invoke(prompt, {
      cwd: input.cwd,
      signal: input.signal,
    });
    if (input.signal?.aborted) return { ok: false, error: "Cancelled" };
    if (res.code !== 0) {
      return {
        ok: false,
        error: `Detail agent exited with code ${res.code}${res.stderr ? `: ${res.stderr.trim()}` : ""}`,
      };
    }

    const json = extractJsonBlock(res.stdout);
    if (!json) {
      errors = ["Could not extract a JSON block from the agent output."];
      continue;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch (e) {
      errors = [`JSON failed to parse: ${e instanceof Error ? e.message : String(e)}`];
      continue;
    }
    const parsed = OutlineSchema.safeParse(parsedJson);
    if (!parsed.success) {
      errors = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
      continue;
    }
    const titleIssues = parsed.data.pages
      .map((p) => {
        const reason = flagRunbookTitle(p.title);
        return reason ? `title "${p.title}": ${reason}` : null;
      })
      .filter((x): x is string => x !== null);
    if (titleIssues.length > 0) {
      errors = titleIssues;
      continue;
    }
    return { ok: true, pages: parsed.data.pages };
  }

  return {
    ok: false,
    error: `Area detail outline failed after ${maxAttempts} attempts${errors.length ? `: ${errors.join("; ")}` : ""}`,
  };
}
