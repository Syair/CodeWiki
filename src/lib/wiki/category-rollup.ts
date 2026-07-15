/**
 * The Category rollup pass (ADR-0032) — the agent-drawn half of the Category
 * tier, the counterpart to Round-1 area *naming* (area-outline.ts). Where the
 * Louvain partition is mechanical and the agent only names it, here the grouping
 * itself is the agent's judgment: reader shelves are semantic, not topological,
 * so an Agent buckets the Areas by meaning. It is licensed to be agent-drawn
 * because a Category makes no coverage claim (it is reference-less) — "mechanical
 * where it accounts, semantic where it only navigates".
 *
 * The agent sees only Area titles and purposes — never source — so the rollup
 * cannot smuggle a file into the coverage denominator. Its input is a fixed set
 * of Areas; its output is a partition of those Areas into a bounded band of
 * named Categories.
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents";
import { extractJson } from "./extract";
import { generateValidatedJson } from "./agent-json";
import { DEFAULT_CATEGORY_BAND, type AreaSummary } from "./categories";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "./title-rule";

/** One proposed Category as the agent emits it — a title, a one-line purpose,
 *  and the Area *handles* (`A0`, `A1`, …) it groups. */
export const CategoryProposalSchema = z.object({
  title: z.string().min(1).max(80),
  purpose: z.string().min(1),
  areas: z.array(z.string().min(1)).min(1),
});
export const CategoryPlanRawSchema = z.object({
  categories: z.array(CategoryProposalSchema).min(1),
});
export type CategoryProposalRaw = z.infer<typeof CategoryProposalSchema>;

/** A resolved Category proposal — Area *page ids*, not handles. */
export type CategoryProposal = { title: string; purpose: string; areaIds: string[] };
/** The finished plan the write step applies. */
export type CategoryPlan = { categories: CategoryProposal[] };

/** Stable `A{index}` handle for an Area, so the agent references short tokens
 *  instead of echoing long page ids. */
function handleFor(index: number): string {
  return `A${index}`;
}

/**
 * Validate an agent's raw plan against the fixed Area set: it must be a true
 * *partition* — every Area assigned exactly once, no unknown handle — sit within
 * the Category band, and use topic-noun titles. Returns the human-readable
 * errors folded into the retry prompt (empty ⇒ valid).
 */
export function validateCategoryPlan(
  raw: z.infer<typeof CategoryPlanRawSchema>,
  handles: readonly string[],
  band: { min: number; max: number } = DEFAULT_CATEGORY_BAND,
): string[] {
  const errors: string[] = [];
  const known = new Set(handles);
  const seen = new Map<string, number>();

  for (const cat of raw.categories) {
    const reason = flagRunbookTitle(cat.title);
    if (reason) errors.push(`Category "${cat.title}": ${reason}`);
    if (cat.areas.length > band.max) {
      errors.push(
        `Category "${cat.title}" groups ${cat.areas.length} Areas; keep a Category to ${band.max} or fewer (split it).`,
      );
    }
    for (const h of cat.areas) {
      if (!known.has(h)) errors.push(`Category "${cat.title}" references unknown Area "${h}".`);
      seen.set(h, (seen.get(h) ?? 0) + 1);
    }
  }

  for (const h of handles) {
    const n = seen.get(h) ?? 0;
    if (n === 0) errors.push(`Area "${h}" was not assigned to any Category.`);
    if (n > 1) errors.push(`Area "${h}" was assigned to ${n} Categories; assign each Area exactly once.`);
  }
  return errors;
}

/**
 * Build the rollup prompt: the Areas as a handle + title + purpose list, and the
 * instruction to partition them into a bounded band of reader-facing Categories.
 * The partition contract (each Area exactly once) is stated explicitly so the
 * agent doesn't drop or duplicate one.
 */
export function buildCategoryRollupPrompt(input: {
  areas: readonly AreaSummary[];
  band?: { min: number; max: number };
  validationErrors?: string[];
}): string {
  const band = input.band ?? DEFAULT_CATEGORY_BAND;
  const areaBlocks = input.areas
    .map((a, i) => `- [${handleFor(i)}] "${a.title}" — ${a.purpose}`)
    .join("\n");
  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Respond with the fenced JSON block only.`
      : "";

  return `You are organizing the top level of a code wiki for CodeWiki. The codebase has been split into **Areas** (subsystems). There are too many Areas to sit at the top level as a flat list, so your job is to group them into a small number of **Categories** — the reader-facing shelves a newcomer scans first.

Group by **meaning**, not by folder or import structure: a Category is "the handful of subsystems a reader thinks about together" (e.g. "Coverage & planning", "Drift", "Generation pipeline"). A Category is a navigation shelf only — it documents no code itself.

## Areas (group every one, exactly once)

${areaBlocks}

## Your task

Partition the Areas into **${band.min}–${band.max} Categories**. For **each** Category emit a JSON object with:

- **title** — ${TITLE_RULE_PROMPT}
- **purpose** — one sentence: what unifies the Areas on this shelf.
- **areas** — the list of Area handles (e.g. "A0", "A3") that belong here.

Every Area handle above must appear in **exactly one** Category — do not drop or duplicate any.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before or after.

\`\`\`json
{
  "categories": [
    { "title": "Coverage & planning", "purpose": "How the wiki measures what it covers and plans what to write next.", "areas": ["A0", "A3"] }
  ]
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retryBlock}`;
}

export type RollUpResult =
  | { ok: true; plan: CategoryPlan }
  | { ok: false; error: string };

/**
 * Drive the rollup agent over a fixed set of Areas, retrying on extraction /
 * schema / partition / title-rule failures via the shared `generateValidatedJson`
 * loop (the same harness as area naming). Resolves Area handles back to page ids.
 */
export async function rollUpCategories(input: {
  areas: readonly AreaSummary[];
  agent: Agent;
  band?: { min: number; max: number };
  maxAttempts?: number;
  cwd?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
}): Promise<RollUpResult> {
  const band = input.band ?? DEFAULT_CATEGORY_BAND;
  const handles = input.areas.map((_, i) => handleFor(i));
  const idByHandle = new Map(input.areas.map((a, i) => [handleFor(i), a.id]));

  const outcome = await generateValidatedJson<
    z.infer<typeof CategoryPlanRawSchema>,
    CategoryPlan
  >({
    agent: input.agent,
    label: "Categorizing",
    buildPrompt: (validationErrors) =>
      buildCategoryRollupPrompt({
        areas: input.areas,
        band,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
      }),
    extract: (stdout) => extractJson(stdout, { requiredKey: "categories" }),
    schema: CategoryPlanRawSchema,
    transform: (data) => {
      const errors = validateCategoryPlan(data, handles, band);
      if (errors.length > 0) return { errors };
      const categories: CategoryProposal[] = data.categories.map((c) => ({
        title: c.title,
        purpose: c.purpose,
        areaIds: c.areas.map((h) => idByHandle.get(h)!),
      }));
      return { value: { categories } };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, plan: outcome.value };
}
