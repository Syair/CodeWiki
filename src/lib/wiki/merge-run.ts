/**
 * Merge / synthesis (COD-94, ADR-0031; deterministic pre-merge COD-108): turns
 * many scout outputs into the batch's reviewable page set.
 *
 * Everything *exact* happens in code first (`merge-plan.ts`): identity
 * validation, exact-duplicate grouping, exact Handoff joining, existing-Page
 * overlap removal, and partitioning into independent ambiguity components.
 * When every component resolves mechanically the merge completes with **zero
 * Agent calls**. Otherwise ONE bounded semantic pass — repository access
 * `none`, no tools — receives only the ambiguous components plus the resolved
 * context it needs, and its output is validated against the supplied
 * evidence: it may select or join supplied candidates, but cannot invent new
 * file references, candidate ids, or Handoff endpoints.
 *
 * Output ordering, deduplication, the proposed-page budget, and source
 * attribution are deterministic in code on both paths.
 */

import type { Agent } from "@/lib/agents";
import { z } from "zod";
import { generateValidatedJson } from "./agent-json";
import {
  ProposedPageSchema,
  extractOutlineJson,
  type ProposedPage,
} from "./outline-schema";
import { flagRunbookTitle } from "./title-rule";
import type { ScoutResult } from "./scout-run";
import type { RoutingMap } from "./routing-map";
import { findDuplicate } from "./expand";
import {
  canonicalReference,
  normalizeTitle,
  planMerge,
  type AmbiguityComponent,
  type MergedDraft,
  type MergePlan,
} from "./merge-plan";
import {
  aggregateProposalEvidence,
  type ProposalEvidence,
} from "./proposal-evidence";
import {
  activeDecisionFor,
  type PlanningDecision,
} from "./planning-decisions";

export { joinableHandoffs } from "./merge-plan";

/** Default reviewable proposed-page budget for a batch (ADR-0031: 6–10). */
export const DEFAULT_PAGE_BUDGET = 8;

const MergedProposalSchema = ProposedPageSchema.extend({
  source_candidate_ids: z.array(z.string()).default([]),
  source_handoff_keys: z.array(z.string()).default([]),
});
const MergeAgentOutputSchema = z.object({ pages: z.array(MergedProposalSchema) });
type MergeAgentOutput = z.infer<typeof MergeAgentOutputSchema>;
export type EvidenceProposedPage = ProposedPage & { evidence: ProposalEvidence };

/* ------------------------------------------------------------------------ */
/* Semantic prompt — ambiguous components only                               */
/* ------------------------------------------------------------------------ */

function renderComponent(component: AmbiguityComponent, index: number): string {
  if (component.kind === "alias") {
    const rows = component.entries
      .map(
        (e) =>
          `- [${e.sliceId} · ${e.areaTitles.join("↔") || "?"}] ${JSON.stringify(e.candidate)}`,
      )
      .join("\n");
    return `### Component ${index + 1} — possible duplicates (merge or keep separate)\n\n${rows}`;
  }
  const rows = component.related.length
    ? component.related
        .map((e) => `- [${e.sliceId}] ${JSON.stringify(e.candidate)}`)
        .join("\n")
    : "- (no candidates from the joined slices)";
  return `### Component ${index + 1} — matching handoff \`${component.join.key}\` (${component.join.kind})

Emitted by [${component.join.emitters.join(", ")}], consumed by [${component.join.consumers.join(", ")}] → you MAY emit one cross-Area Flow for this crossing (cite it via \`source_handoff_keys\`).

Related candidates from the joined slices:

${rows}`;
}

/**
 * The one bounded semantic prompt (COD-108): only the ambiguous components,
 * plus the resolved titles and existing pages needed to avoid duplication.
 * Exactly-resolved candidates are NOT re-sent.
 */
export function buildMergePrompt(input: {
  components: readonly AmbiguityComponent[];
  resolvedTitles: readonly string[];
  existingTitles: readonly string[];
  pageBudget: number;
  planningBrief?: string;
  activeDecisions?: readonly PlanningDecision[];
  validationErrors?: string[];
}): string {
  const componentBlock = input.components
    .map((component, index) => renderComponent(component, index))
    .join("\n\n");

  const resolvedBlock = input.resolvedTitles.length
    ? input.resolvedTitles.map((t) => `- ${t}`).join("\n")
    : "- (none)";
  const existingBlock = input.existingTitles.length
    ? input.existingTitles.map((t) => `- ${t}`).join("\n")
    : "- (none)";
  const briefBlock = input.planningBrief
    ? `## Existing wiki Planning Brief\n\n\`\`\`json\n${input.planningBrief}\n\`\`\``
    : "";
  const decisionBlock = input.activeDecisions?.length
    ? `## Concepts the user already decided against\n\n${input.activeDecisions
        .map((decision) => `- ${decision.title} (${decision.reason})`)
        .join("\n")}\n\nDo not replay these concepts.`
    : "";

  const retry =
    input.validationErrors && input.validationErrors.length
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Fenced JSON only.`
      : "";

  return `You are the **semantic merge** step of CodeWiki coverage planning. The exact merge work is already done in code — only the genuinely ambiguous components below need your judgment.

## Ambiguous components (each is independent — decide each on its own)

${componentBlock}

## Pages already resolved mechanically (do NOT re-propose these)

${resolvedBlock}

## Existing pages (do NOT duplicate; propose new pages only)

${existingBlock}

${briefBlock}

${decisionBlock}

## Your task

For each component decide: merge possible duplicates into one page, keep genuinely distinct candidates as separate pages, and optionally turn a matching handoff into a single cross-Area Flow. Emit **at most ${input.pageBudget}** pages total.

For each page emit \`{ "title", "type", "purpose", "topic", "candidate_references": [...], "source_candidate_ids": [...], "source_handoff_keys": [...] }\` — titles as topic nouns (never ending in "flow" or starting with "How"). Every source id/key must be copied exactly from the components above; only join handoffs listed above; never invent a crossing that was not reported.

Copy candidate_references from the supplied candidates. When merging or joining candidates, combine and deduplicate those references; never invent a reference or change its \`kind\`. The only valid reference shapes are:

- \`{ "kind": "file", "path": "src/x.ts" }\`
- \`{ "kind": "symbol", "path": "src/x.ts", "symbol": "name" }\`
- \`{ "kind": "lines", "path": "src/x.ts", "lines": [12, 24] }\`

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**:

\`\`\`json
{ "pages": [ { "title": "Example", "type": "flow", "purpose": "Example purpose", "topic": "Document the example.", "candidate_references": [{ "kind": "file", "path": "src/x.ts" }], "source_candidate_ids": ["candidate:..."], "source_handoff_keys": [] } ] }
\`\`\`

An empty \`pages\` array is valid when no component warrants a page. No trailing commas.${retry}`;
}

/* ------------------------------------------------------------------------ */
/* Merge                                                                     */
/* ------------------------------------------------------------------------ */

export type MergeResult =
  | { ok: true; pages: EvidenceProposedPage[]; hiddenByDecisions: number }
  | { ok: false; error: string };

/** Deterministic final assembly shared by both paths: dedup by typed identity,
 * order by gaps-addressed then title, cap, aggregate evidence, apply
 * decisions. */
function finalizeMerge(input: {
  drafts: readonly MergedDraft[];
  scouts: readonly ScoutResult[];
  plan: MergePlan;
  existingMap?: RoutingMap;
  activeDecisions?: readonly PlanningDecision[];
  pageBudget: number;
}): { pages: EvidenceProposedPage[]; hiddenByDecisions: number } {
  const map = input.existingMap;
  const seen = new Set<string>();
  const enriched = [...input.drafts]
    .sort((a, b) => b.uniqueGaps - a.uniqueGaps || a.title.localeCompare(b.title))
    .filter((draft) => {
      const identity = `${draft.type}::${normalizeTitle(draft.title)}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    .filter((draft) => !map || !findDuplicate(map, draft.title))
    .slice(0, input.pageBudget)
    .map((draft) => ({
      title: draft.title,
      type: draft.type,
      purpose: draft.purpose,
      topic: draft.topic,
      candidate_references: draft.candidate_references,
      evidence: map
        ? aggregateProposalEvidence({
            sourceCandidateIds: draft.source_candidate_ids,
            sourceHandoffKeys: draft.source_handoff_keys,
            scouts: input.scouts,
            joinableHandoffs: input.plan.joins,
            title: draft.title,
            candidateReferences: draft.candidate_references,
            map,
          })
        : {
            sourceSliceIds: [],
            targetFiles: [],
            nearbyPageIds: [],
            areaIds: [],
            handoffs: [],
            evidenceHash: "",
            noveltyMatches: [],
          },
    }));
  const pages = enriched.filter(
    (page) => !map || !activeDecisionFor(input.activeDecisions ?? [], page, map),
  );
  return { pages, hiddenByDecisions: enriched.length - pages.length };
}

/**
 * Merge the scout summaries. Exact consolidation is mechanical
 * (`planMerge`); a single bounded no-tools Agent call runs only when
 * ambiguity components remain. Returns at most `pageBudget` pages. With no
 * candidates, returns an empty set without spending an Agent call.
 */
export async function mergeScoutProposals(input: {
  scouts: readonly ScoutResult[];
  existingTitles: readonly string[];
  existingMap?: RoutingMap;
  planningBrief?: string;
  activeDecisions?: readonly PlanningDecision[];
  agent: Agent;
  pageBudget?: number;
  cwd?: string;
  signal?: AbortSignal;
  maxAttempts?: number;
  onValidationRetry?: () => void;
}): Promise<MergeResult> {
  if (input.signal?.aborted) return { ok: false, error: "Cancelled" };
  const pageBudget = Math.max(1, input.pageBudget ?? DEFAULT_PAGE_BUDGET);
  const totalCandidates = input.scouts.reduce((n, s) => n + s.candidates.length, 0);
  if (totalCandidates === 0) return { ok: true, pages: [], hiddenByDecisions: 0 };

  const planned = planMerge({ scouts: input.scouts, existingMap: input.existingMap });
  if (!planned.ok) {
    return {
      ok: false,
      error: `Merge evidence failed validation: ${planned.errors.join("; ")}`,
    };
  }
  const plan = planned.plan;

  /* Fully mechanical: every component resolved exactly — no Agent call. */
  if (plan.components.length === 0) {
    const { pages, hiddenByDecisions } = finalizeMerge({
      drafts: plan.resolved,
      scouts: input.scouts,
      plan,
      existingMap: input.existingMap,
      activeDecisions: input.activeDecisions,
      pageBudget,
    });
    return { ok: true, pages, hiddenByDecisions };
  }

  /* One bounded semantic pass over the ambiguous components only. */
  const allowedIds = new Set(plan.allowedCandidateIds);
  const allowedKeys = new Set(plan.allowedHandoffKeys);
  const allowedRefs = new Set(plan.allowedReferences);
  const resolvedTitles = plan.resolved.map((draft) => draft.title).sort();
  const outcome = await generateValidatedJson<MergeAgentOutput, MergedDraft[]>({
    agent: input.agent,
    label: "Merge",
    buildPrompt: (validationErrors) =>
      buildMergePrompt({
        components: plan.components,
        resolvedTitles,
        existingTitles: input.existingTitles,
        planningBrief: input.planningBrief,
        activeDecisions: input.activeDecisions,
        pageBudget,
        validationErrors: validationErrors.length ? validationErrors : undefined,
      }),
    extract: extractOutlineJson,
    schema: MergeAgentOutputSchema,
    transform: (data) => {
      const titleIssues = data.pages
        .map((p) => {
          const reason = flagRunbookTitle(p.title);
          return reason ? `title "${p.title}": ${reason}` : null;
        })
        .filter((x): x is string => x !== null);
      if (titleIssues.length) return { errors: titleIssues };
      // Evidence-backed output only: sources and references must be copied
      // from the supplied components — nothing invented (COD-108).
      const sourceErrors = data.pages.flatMap((page, index) => [
        ...page.source_candidate_ids
          .filter((id) => !allowedIds.has(id))
          .map((id) => `pages.${index}.source_candidate_ids: unknown candidate "${id}"`),
        ...page.source_handoff_keys
          .filter((key) => !allowedKeys.has(key))
          .map((key) => `pages.${index}.source_handoff_keys: unknown handoff "${key}"`),
        ...(page.source_candidate_ids.length === 0 && page.source_handoff_keys.length === 0
          ? [`pages.${index}: at least one source candidate or handoff is required`]
          : []),
        ...page.candidate_references
          .filter((ref) => !allowedRefs.has(canonicalReference(ref)))
          .map(
            (ref) =>
              `pages.${index}.candidate_references: reference ${canonicalReference(ref)} was not supplied by any component candidate`,
          ),
      ]);
      if (sourceErrors.length) return { errors: sourceErrors };
      return {
        value: data.pages.map((page) => {
          const gaps = new Set(
            input.scouts.flatMap((scout) =>
              scout.candidates
                .filter((candidate) => page.source_candidate_ids.includes(candidate.candidateId))
                .flatMap((candidate) => candidate.seed_gaps_addressed),
            ),
          );
          return {
            title: page.title,
            type: page.type,
            purpose: page.purpose,
            topic: page.topic,
            candidate_references: page.candidate_references,
            source_candidate_ids: [...page.source_candidate_ids].sort(),
            source_handoff_keys: [...page.source_handoff_keys].sort(),
            uniqueGaps: gaps.size,
          };
        }),
      };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    // Merge input is self-contained evidence — the run must not spend tool
    // rounds re-exploring the repository (COD-105 / ADR-0043).
    repositoryAccess: { mode: "none" },
    attribution: { stage: "merge" },
    signal: input.signal,
    onValidationRetry: input.onValidationRetry,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };

  const { pages, hiddenByDecisions } = finalizeMerge({
    drafts: [...plan.resolved, ...outcome.value],
    scouts: input.scouts,
    plan,
    existingMap: input.existingMap,
    activeDecisions: input.activeDecisions,
    pageBudget,
  });
  return { ok: true, pages, hiddenByDecisions };
}
