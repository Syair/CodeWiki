/**
 * The consolidation judge (ADR-0015's "an agent judges the proposal", finally
 * wired). The detector in `consolidate.ts` is deliberately dumb — pure
 * reference-overlap arithmetic — which makes it auditable but also blind to
 * meaning: it will happily file a page under an unrelated sibling that shares
 * its files, or a broad concept under a narrow helper. This module is the
 * semantic layer between that heuristic and the human reviewer.
 *
 * The judge sees only page **titles, purposes, and Category shelves — never
 * references or source** (`repositoryAccess: none`), the same firewall that
 * licenses the Category rollup (ADR-0032): a judgment pass that cannot read
 * files cannot smuggle anything into the coverage denominator, and the overlap
 * numbers are already settled by the detector.
 *
 * Verdicts **annotate, never delete**: a flagged candidate still reaches the
 * review UI — unchecked, carrying the judge's one-line reason — so the human
 * stays the only actor who commits structural change (ADR-0003/0015).
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents/agent";
import { extractJson } from "@/lib/wiki/citations/extract";
import { generateValidatedJson } from "@/lib/wiki/runtime/agent-json";
import type { EnrichedMerge, EnrichedProposal, EnrichedReparent, PageRef } from "./consolidate";

export type CandidateVerdict = {
  kind: "merge" | "reparent";
  /** The candidate's subject: `dissolve.id` for a merge, `page.id` for a re-parent. */
  id: string;
  /**
   * The candidate's *destination*: `keep.id` for a merge, `newParent.id` for a
   * re-parent. Identity is the pair, never the subject alone — the judge is
   * asked about a specific move, and the detector re-runs against live state
   * between the client's fetch and this pass. Keyed on `id` alone, a verdict
   * about "file P under X" joined to a displayed row proposing "file P under
   * Y" and read as if it had judged that move.
   */
  target: string;
  verdict: "endorse" | "flag";
  /** Present on every flag — the one-line, reviewer-actionable objection. */
  reason?: string;
};

export type JudgeOutcome =
  | { ok: true; verdicts: CandidateVerdict[] }
  | { ok: false; error: string };

const JudgementSchema = z.object({
  candidate: z.string().min(1),
  verdict: z.enum(["endorse", "flag"]),
  reason: z.string().min(1).optional(),
});
export const JudgePlanRawSchema = z.object({
  judgements: z.array(JudgementSchema).min(1),
});
export type JudgePlanRaw = z.infer<typeof JudgePlanRawSchema>;

/** Stable `C{index}` handle so the agent references short tokens, not page ids. */
function handleFor(index: number): string {
  return `C${index}`;
}

type Candidate = {
  handle: string;
  kind: "merge" | "reparent";
  id: string;
  target: string;
  line: string;
};

function quoted(page: PageRef): string {
  return `"${page.title}" — ${page.purpose}`;
}

/** The shelf phrase for a re-parent: stays / moves out of A into B / onto B. */
function shelfPhrase(r: EnrichedReparent): string {
  if (!r.categoryChanged) {
    return r.newCategory ? `stays in "${r.newCategory.title}"` : "no Category shelf involved";
  }
  if (r.currentCategory && r.newCategory) {
    return `MOVES OUT of "${r.currentCategory.title}" INTO "${r.newCategory.title}"`;
  }
  if (r.newCategory) return `moves onto the "${r.newCategory.title}" shelf`;
  return `moves off the "${r.currentCategory!.title}" shelf`;
}

function mergeLine(m: EnrichedMerge): string {
  const shelf = m.crossCategory
    ? m.dissolveCategory && m.keepCategory
      ? ` Category: content MOVES OUT of "${m.dissolveCategory.title}" INTO "${m.keepCategory.title}".`
      : ""
    : "";
  return `Merge: dissolve ${quoted(m.dissolve)} INTO ${quoted(m.keep)}.${shelf}`;
}

function reparentLine(r: EnrichedReparent): string {
  const from = r.currentParent
    ? `currently under ${quoted(r.currentParent)}`
    : "currently a root";
  return `Re-parent: file ${quoted(r.page)} UNDER ${quoted(r.newParent)} (${from}). Category: ${shelfPhrase(r)}.`;
}

/** Flatten a proposal into prompt candidates, merges first (stable handles). */
export function judgeCandidates(proposal: EnrichedProposal): Candidate[] {
  const candidates: Candidate[] = [];
  for (const m of proposal.merges) {
    candidates.push({
      handle: handleFor(candidates.length),
      kind: "merge",
      id: m.dissolve.id,
      target: m.keep.id,
      line: mergeLine(m),
    });
  }
  for (const r of proposal.reparents) {
    candidates.push({
      handle: handleFor(candidates.length),
      kind: "reparent",
      id: r.page.id,
      target: r.newParent.id,
      line: reparentLine(r),
    });
  }
  return candidates;
}

/**
 * Validate a raw judgement set against the fixed candidate list: every handle
 * judged exactly once, no unknown handles, and every flag carries a reason.
 * Returns human-readable errors folded into the retry prompt (empty ⇒ valid).
 */
export function validateJudgePlan(
  raw: JudgePlanRaw,
  handles: readonly string[],
): string[] {
  const errors: string[] = [];
  const known = new Set(handles);
  const seen = new Map<string, number>();
  for (const j of raw.judgements) {
    if (!known.has(j.candidate)) errors.push(`Unknown candidate "${j.candidate}".`);
    seen.set(j.candidate, (seen.get(j.candidate) ?? 0) + 1);
    if (j.verdict === "flag" && !j.reason?.trim()) {
      errors.push(`Candidate "${j.candidate}" is flagged without a reason; every flag needs one.`);
    }
  }
  for (const h of handles) {
    const n = seen.get(h) ?? 0;
    if (n === 0) errors.push(`Candidate "${h}" was not judged.`);
    if (n > 1) errors.push(`Candidate "${h}" was judged ${n} times; judge each exactly once.`);
  }
  return errors;
}

/**
 * Build the judge prompt: candidates as handle + meaning-only description
 * lines, and the instruction to endorse or flag each one. Titles, purposes,
 * and shelf names only — the prompt must never carry reference paths.
 */
export function buildJudgePrompt(input: {
  candidates: readonly Candidate[];
  validationErrors?: string[];
}): string {
  const candidateBlocks = input.candidates
    .map((c) => `- [${c.handle}] ${c.line}`)
    .join("\n");
  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Respond with the fenced JSON block only.`
      : "";

  return `You are reviewing a proposed reorganization of a code wiki for CodeWiki. A deterministic heuristic already selected these candidates by comparing which source files pages cite — the overlap numbers are settled and are not your concern. Your job is ONLY the semantic sniff test: **judged by meaning, is each proposed destination a sensible home?**

For each candidate, answer **endorse** (a reader looking for this page would expect to find it there) or **flag** (the relationship reads wrong). Flag when:

- the two pages concern unrelated topics that merely touch shared files (e.g. a credentials flow proposed as the parent of a model-catalog module);
- a broad concept would be filed under one of its narrow helpers (inversion — the helper belongs under the concept, not the reverse);
- a page would leave a Category shelf where it plainly belongs — the "Category:" note marks every shelf change; treat those with extra suspicion.

Endorse freely when the pairing is natural: flags exist to catch real misfiles, not to veto tidy-up.

## Candidates

${candidateBlocks}

## Your task

For **each** candidate emit a JSON object with:

- **candidate** — its handle (e.g. "C0").
- **verdict** — "endorse" or "flag".
- **reason** — required for every flag: one sentence under 140 characters a reviewer can act on. Omit for endorsements.

Every candidate handle above must appear **exactly once** — do not drop or duplicate any.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before or after.

\`\`\`json
{
  "judgements": [
    { "candidate": "C0", "verdict": "endorse" },
    { "candidate": "C1", "verdict": "flag", "reason": "A credentials flow is not a sensible parent for the model-catalog module." }
  ]
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retryBlock}`;
}

/**
 * Drive the judge agent over an enriched proposal, retrying on extraction /
 * schema / coverage failures via the shared `generateValidatedJson` loop.
 * Invoked with `repositoryAccess: none` — the judge reads meaning, not source.
 * An empty proposal short-circuits to an empty verdict list without an
 * agent invocation.
 */
export async function judgeConsolidation(input: {
  proposal: EnrichedProposal;
  agent: Agent;
  maxAttempts?: number;
  cwd?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
}): Promise<JudgeOutcome> {
  const candidates = judgeCandidates(input.proposal);
  if (candidates.length === 0) return { ok: true, verdicts: [] };
  const handles = candidates.map((c) => c.handle);
  const byHandle = new Map(candidates.map((c) => [c.handle, c]));

  const outcome = await generateValidatedJson<JudgePlanRaw, CandidateVerdict[]>({
    agent: input.agent,
    label: "Judging",
    buildPrompt: (validationErrors) =>
      buildJudgePrompt({
        candidates,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
      }),
    extract: (stdout) => extractJson(stdout, { requiredKey: "judgements" }),
    schema: JudgePlanRawSchema,
    transform: (data) => {
      const errors = validateJudgePlan(data, handles);
      if (errors.length > 0) return { errors };
      const verdicts: CandidateVerdict[] = data.judgements.map((j) => {
        const c = byHandle.get(j.candidate)!;
        return {
          kind: c.kind,
          id: c.id,
          target: c.target,
          verdict: j.verdict,
          ...(j.verdict === "flag" ? { reason: j.reason!.trim() } : {}),
        };
      });
      return { value: verdicts };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    repositoryAccess: { mode: "none" },
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, verdicts: outcome.value };
}
