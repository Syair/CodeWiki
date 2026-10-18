/**
 * The Category rollup pass (ADR-0032) — the agent-drawn half of the Category
 * tier, the counterpart to Round-1 area *naming* (area-outline.ts). Where the
 * Louvain partition is mechanical and the agent only names it, here the grouping
 * itself is the agent's judgment: reader shelves are semantic, not topological,
 * so an Agent buckets top-level Pages by meaning. It is licensed to be agent-drawn
 * because a Category makes no coverage claim (it is reference-less) — "mechanical
 * where it accounts, semantic where it only navigates".
 *
 * The agent sees only Page titles, purposes, and roles — never source — so the rollup
 * cannot smuggle a file into the coverage denominator. Its input is a fixed set
 * of Pages; its output is a partition of those Pages into named Categories each
 * holding a bounded band of Pages.
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents/agent";
import { extractJson } from "@/lib/wiki/citations/extract";
import { generateValidatedJson } from "@/lib/wiki/runtime/agent-json";
import { DEFAULT_CATEGORY_BAND, type CategorizationPageSummary } from "./categories";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "@/lib/wiki/links/title-rule";

/** One proposed Category as the agent emits it — a title, a one-line purpose,
 *  and the Page *handles* (`P0`, `P1`, …) it groups. */
export const CategoryProposalSchema = z.object({
  title: z.string().min(1).max(80),
  purpose: z.string().min(1),
  pages: z.array(z.string().min(1)).min(1),
});
export const CategoryPlanRawSchema = z.object({
  categories: z.array(CategoryProposalSchema).min(1),
});
export type CategoryProposalRaw = z.infer<typeof CategoryProposalSchema>;

/** A resolved Category proposal — Page ids, not handles. */
export type CategoryProposal = { title: string; purpose: string; pageIds: string[] };
/** The finished plan the write step applies. */
export type CategoryPlan = { categories: CategoryProposal[] };

/** Stable `P{index}` handle for a Page, so the agent references short tokens
 *  instead of echoing long page ids. */
function handleFor(index: number): string {
  return `P${index}`;
}

/**
 * Validate an agent's raw plan against the fixed Page set: it must be a true
 * *partition* — every Page assigned exactly once, with no unknown handle — and
 * use topic-noun titles. Returns the human-readable errors folded into the retry
 * prompt (empty ⇒ valid).
 *
 * Category size is a semantic-navigation preference, not a structural invariant.
 * The prompt states the preferred band, but a coherent shelf outside that band is
 * valid; ADR-0032 treats split/merge as gated rebalance proposals rather than a
 * reason to reject an otherwise complete partition.
 */
export function validateCategoryPlan(
  raw: z.infer<typeof CategoryPlanRawSchema>,
  handles: readonly string[],
): string[] {
  const errors: string[] = [];
  const known = new Set(handles);
  const seen = new Map<string, number>();

  for (const cat of raw.categories) {
    const reason = flagRunbookTitle(cat.title);
    if (reason) errors.push(`Category "${cat.title}": ${reason}`);

    for (const h of cat.pages) {
      if (!known.has(h)) errors.push(`Category "${cat.title}" references unknown Page "${h}".`);
      seen.set(h, (seen.get(h) ?? 0) + 1);
    }
  }

  for (const h of handles) {
    const n = seen.get(h) ?? 0;
    if (n === 0) errors.push(`Page "${h}" was not assigned to any Category.`);
    if (n > 1) errors.push(`Page "${h}" was assigned to ${n} Categories; assign each Page exactly once.`);
  }
  return errors;
}

/**
 * Build the rollup prompt: the Pages as a handle + role + title + purpose list,
 * and the instruction to partition them into reader-facing Categories. The band
 * is a soft legibility target; semantic coherence may justify a larger or smaller
 * shelf. The partition contract (each Page exactly once) remains strict.
 */
export function buildCategoryRollupPrompt(input: {
  pages: readonly CategorizationPageSummary[];
  band?: { min: number; max: number };
  validationErrors?: string[];
}): string {
  const band = input.band ?? DEFAULT_CATEGORY_BAND;
  const pageBlocks = input.pages
    .map((page, i) => `- [${handleFor(i)}] (${page.role}) "${page.title}" — ${page.purpose}`)
    .join("\n");
  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Respond with the fenced JSON block only.`
      : "";

  return `You are organizing the top level of a code wiki for CodeWiki. There are too many top-level Pages to present as a flat list, so your job is to group them into a small number of **Categories** — the reader-facing shelves a newcomer scans first.

Group by **meaning**, not by folder or import structure: a Category is "the handful of subsystems a reader thinks about together" (e.g. "Coverage & planning", "Drift", "Generation pipeline"). A Category is a navigation shelf only — it documents no code itself.

## Top-level Pages (group every one, exactly once)

${pageBlocks}

## Your task

Aim for **${band.min}–${band.max} Pages** per Category, but prefer semantic coherence over an artificial split: a Category may exceed that target when its Pages belong together. Use the fewest coherent shelves that keeps the top level scannable. For **each** Category emit a JSON object with:

- **title** — ${TITLE_RULE_PROMPT}
- **purpose** — one sentence: what unifies the Pages on this shelf.
- **pages** — the list of Page handles (e.g. "P0", "P3") that belong here.

Every Page handle above must appear in **exactly one** Category — do not drop or duplicate any.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before or after.

\`\`\`json
{
  "categories": [
    { "title": "Coverage & planning", "purpose": "How the wiki measures what it covers and plans what to write next.", "pages": ["P0", "P3"] }
  ]
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retryBlock}`;
}

export type RollUpResult =
  | { ok: true; plan: CategoryPlan }
  | { ok: false; error: string };

/**
 * Drive the rollup agent over a fixed set of Pages, retrying on extraction /
 * schema / partition / title-rule failures via the shared `generateValidatedJson`
 * loop (the same harness as area naming). Resolves Page handles back to page ids.
 */
export async function rollUpCategories(input: {
  pages: readonly CategorizationPageSummary[];
  agent: Agent;
  band?: { min: number; max: number };
  maxAttempts?: number;
  cwd?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
}): Promise<RollUpResult> {
  const band = input.band ?? DEFAULT_CATEGORY_BAND;
  const handles = input.pages.map((_, i) => handleFor(i));
  const idByHandle = new Map(input.pages.map((page, i) => [handleFor(i), page.id]));

  const outcome = await generateValidatedJson<
    z.infer<typeof CategoryPlanRawSchema>,
    CategoryPlan
  >({
    agent: input.agent,
    label: "Categorizing",
    buildPrompt: (validationErrors) =>
      buildCategoryRollupPrompt({
        pages: input.pages,
        band,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
      }),
    extract: (stdout) => extractJson(stdout, { requiredKey: "categories" }),
    schema: CategoryPlanRawSchema,
    transform: (data) => {
      const errors = validateCategoryPlan(data, handles);
      if (errors.length > 0) return { errors };
      const categories: CategoryProposal[] = data.categories.map((c) => ({
        title: c.title,
        purpose: c.purpose,
        pageIds: c.pages.map((h) => idByHandle.get(h)!),
      }));
      return { value: { categories } };
    },
    maxAttempts: input.maxAttempts,
    // The rollup is the last Agent call a bootstrap run makes; unlabelled, its
    // cost and its failures landed in the telemetry "other" bucket, so the one
    // stage that can redden a finished run was the one stage cost couldn't name.
    attribution: { stage: "categorize" },
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, plan: outcome.value };
}
