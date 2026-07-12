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
import {
  OutlineSchema,
  extractOutlineJson,
  type Outline,
  type ProposedPage,
} from "../outline-schema";
import { generateValidatedJson } from "../agent-json";
import type { Reference } from "../schema";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "../title-rule";
import { formatIntentMarkers, type IntentMarker } from "./intent-markers";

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
  /** Intent markers (NOTE/WHY/HACK/…) scanned from this area's files (COD-52). */
  markers?: IntentMarker[];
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

  const markerBlock =
    input.markers && input.markers.length > 0
      ? `## Documented intent (from inline comments)\n\nNOTE/WHY/HACK/TODO/FIXME markers the authors left in these files — the *why* behind the code. Fold the relevant rationale into the pages and cite the \`file:line\`.\n\n${formatIntentMarkers(
          input.markers,
        )}\n\n`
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

${markerBlock}## Your task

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

/**
 * Drive the detail-outline agent over one Area's files, with retry. The
 * validate/retry loop is the shared `generateValidatedJson` (COD-46); this only
 * supplies the detail specifics — prompt, the pages-shaped `OutlineSchema`, the
 * pages-aware `extractOutlineJson`, and the title-rule transform.
 */
export async function proposeAreaDetail(input: {
  areaTitle: string;
  files: string[];
  survey?: string;
  /** Intent markers scanned from this area's files, to surface documented rationale (COD-52). */
  markers?: IntentMarker[];
  agent: Agent;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
  /**
   * Cap on files shown in the prompt (COD-94). Defaults to `DEFAULT_FILES_LIMIT`
   * for the legacy whole-Area deepen path. A Coverage-scoped plan (COD-71) passes
   * `files.length` so the prompt shows *exactly* its already-bounded target set —
   * the prompt scope then equals the measured `PlanningScope`, never a re-sorted
   * or re-truncated subset (AC#1).
   */
  filesLimit?: number;
}): Promise<ProposeDetailResult> {
  const outcome = await generateValidatedJson<Outline, ProposedPage[]>({
    agent: input.agent,
    label: "Detail",
    buildPrompt: (validationErrors) =>
      buildAreaDetailPrompt({
        areaTitle: input.areaTitle,
        files: input.files,
        survey: input.survey,
        markers: input.markers,
        filesLimit: input.filesLimit,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
      }),
    extract: extractOutlineJson,
    schema: OutlineSchema,
    transform: (data) => {
      const titleIssues = data.pages
        .map((p) => {
          const reason = flagRunbookTitle(p.title);
          return reason ? `title "${p.title}": ${reason}` : null;
        })
        .filter((x): x is string => x !== null);
      if (titleIssues.length > 0) return { errors: titleIssues };
      return { value: data.pages };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, pages: outcome.value };
}
