/**
 * Merge / synthesis (COD-94, ADR-0031): the one compact Agent pass that turns
 * many scout outputs into the batch's reviewable page set. It:
 *
 *   - merges duplicate candidates across scouts;
 *   - joins matching Handoffs (emit ↔ consume, same key) into cross-Area Flows —
 *     joining only handoffs the scouts actually reported, never inventing one;
 *   - drops candidates that overlap existing pages (additive-only — it proposes
 *     new pages, never edits to existing/locked ones);
 *   - caps output to the proposed-page budget (enforced here, so review opens to
 *     a reviewable 6–10, not 50 raw candidates).
 *
 * It consumes *scout summaries*, not the whole repository. Like scouts, it is on
 * the Agent side of ADR-0031's determinism boundary — contract-tested with a
 * fake agent. The page-budget cap is also enforced in code as a hard backstop.
 */

import type { Agent } from "@/lib/agents";
import { z } from "zod";
import { generateValidatedJson } from "./agent-json";
import { ProposedPageSchema, extractOutlineJson, type ProposedPage } from "./outline-schema";
import { flagRunbookTitle } from "./title-rule";
import type { ScoutResult, ScoutHandoff } from "./scout-run";
import type { RoutingMap } from "./routing-map";
import { findDuplicate } from "./expand";
import {
  aggregateProposalEvidence,
  type ProposalEvidence,
} from "./proposal-evidence";
import {
  activeDecisionFor,
  type PlanningDecision,
} from "./planning-decisions";

/** Default reviewable proposed-page budget for a batch (ADR-0031: 6–10). */
export const DEFAULT_PAGE_BUDGET = 8;

const MergedProposalSchema = ProposedPageSchema.extend({
  source_candidate_ids: z.array(z.string()).default([]),
  source_handoff_keys: z.array(z.string()).default([]),
});
const MergeAgentOutputSchema = z.object({ pages: z.array(MergedProposalSchema) });
type MergeAgentOutput = z.infer<typeof MergeAgentOutputSchema>;
export type EvidenceProposedPage = ProposedPage & { evidence: ProposalEvidence };

/** Handoff pairs the scouts reported that *match* (emit ↔ consume, same key). */
export function joinableHandoffs(
  scouts: readonly ScoutResult[],
): { key: string; kind: ScoutHandoff["kind"]; emitters: string[]; consumers: string[] }[] {
  type Agg = { kind: ScoutHandoff["kind"]; emitters: Set<string>; consumers: Set<string> };
  const byKey = new Map<string, Agg>();
  for (const s of scouts) {
    for (const h of s.handoffs) {
      const agg =
        byKey.get(h.key) ??
        byKey.set(h.key, { kind: h.kind, emitters: new Set(), consumers: new Set() }).get(h.key)!;
      (h.direction === "emit" ? agg.emitters : agg.consumers).add(s.sliceId);
    }
  }
  // A joinable handoff has at least one emitter AND one consumer, from
  // *different* slices — that is a real crossing, not a slice talking to itself.
  return [...byKey.entries()]
    .map(([key, a]) => ({
      key,
      kind: a.kind,
      emitters: [...a.emitters].sort(),
      consumers: [...a.consumers].sort(),
    }))
    .filter((h) => {
      const combined = new Set([...h.emitters, ...h.consumers]);
      return h.emitters.length > 0 && h.consumers.length > 0 && combined.size > 1;
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function buildMergePrompt(input: {
  scouts: readonly ScoutResult[];
  existingTitles: readonly string[];
  pageBudget: number;
  planningBrief?: string;
  activeDecisions?: readonly PlanningDecision[];
  validationErrors?: string[];
}): string {
  const { scouts, existingTitles, pageBudget } = input;

  const candidateBlock = scouts
    .flatMap((s) =>
      s.candidates.map(
        (c) =>
          `- [${s.sliceId} · ${s.areaTitles.join("↔") || "?"}] ${JSON.stringify(c)}`,
      ),
    )
    .join("\n");

  const joins = joinableHandoffs(scouts);
  const joinBlock = joins.length
    ? joins
        .map(
          (h) =>
            `- \`${h.key}\` (${h.kind}): emitted by [${h.emitters.join(", ")}], consumed by [${h.consumers.join(", ")}] → candidate cross-Area Flow`,
        )
        .join("\n")
    : "- (no matching handoffs reported)";

  const existingBlock = existingTitles.length
    ? existingTitles.map((t) => `- ${t}`).join("\n")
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

  return `You are the **merge** step of CodeWiki coverage planning. Several scouts proposed pages for different slices of a codebase. Synthesize them into ONE reviewable page set.

## Scout candidates

${candidateBlock || "- (none)"}

## Matching handoffs (each links two slices into a cross-Area Flow)

${joinBlock}

## Existing pages (do NOT duplicate; propose new pages only)

${existingBlock}

${briefBlock}

${decisionBlock}

## Your task

Produce a merged set of **at most ${pageBudget}** proposed pages:

1. **Merge duplicates** — when two scouts proposed the same page, emit it once.
2. **Join handoffs** — for each matching handoff above, you MAY emit a single cross-Area Flow that follows the behavior across the boundary. Only join handoffs listed above; never invent a crossing that was not reported.
3. **Drop overlap** — omit any candidate already covered by an existing page.
4. **Rank and cap** — keep the ${pageBudget} highest-value pages (most unique gaps addressed, cross-Area breadth first).

For each page emit \`{ "title", "type", "purpose", "topic", "candidate_references": [...], "source_candidate_ids": [...], "source_handoff_keys": [...] }\` — titles as topic nouns (never ending in "flow" or starting with "How"). Every source id/key must be copied exactly from the supplied candidates or matching handoffs.

Copy candidate_references from the scout candidates. When merging or joining candidates, combine and deduplicate those references; never invent a reference or change its \`kind\`. The only valid reference shapes are:

- \`{ "kind": "file", "path": "src/x.ts" }\`
- \`{ "kind": "symbol", "path": "src/x.ts", "symbol": "name" }\`
- \`{ "kind": "lines", "path": "src/x.ts", "lines": [12, 24] }\`

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**:

\`\`\`json
{ "pages": [ { "title": "Example", "type": "flow", "purpose": "Example purpose", "topic": "Document the example.", "candidate_references": [{ "kind": "file", "path": "src/x.ts" }], "source_candidate_ids": ["candidate:..."], "source_handoff_keys": [] } ] }
\`\`\`

No trailing commas.${retry}`;
}

export type MergeResult =
  | { ok: true; pages: EvidenceProposedPage[]; hiddenByDecisions: number }
  | { ok: false; error: string };

/**
 * Run the merge Agent over the scout summaries. Returns at most `pageBudget`
 * pages (the cap is enforced in code too). With no candidates, returns an empty
 * set without spending an Agent call.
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
  const pageBudget = Math.max(1, input.pageBudget ?? DEFAULT_PAGE_BUDGET);
  const totalCandidates = input.scouts.reduce((n, s) => n + s.candidates.length, 0);
  if (totalCandidates === 0) return { ok: true, pages: [], hiddenByDecisions: 0 };

  const candidateIds = new Set(
    input.scouts.flatMap((scout) => scout.candidates.map((candidate) => candidate.candidateId)),
  );
  const joins = joinableHandoffs(input.scouts);
  const handoffKeys = new Set(joins.map((handoff) => handoff.key));
  let hiddenByDecisions = 0;
  const outcome = await generateValidatedJson<MergeAgentOutput, EvidenceProposedPage[]>({
    agent: input.agent,
    label: "Merge",
    buildPrompt: (validationErrors) =>
      buildMergePrompt({
        scouts: input.scouts,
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
      const sourceErrors = data.pages.flatMap((page, index) => [
        ...page.source_candidate_ids
          .filter((id) => !candidateIds.has(id))
          .map((id) => `pages.${index}.source_candidate_ids: unknown candidate "${id}"`),
        ...page.source_handoff_keys
          .filter((key) => !handoffKeys.has(key))
          .map((key) => `pages.${index}.source_handoff_keys: unknown handoff "${key}"`),
        ...(page.source_candidate_ids.length === 0 && page.source_handoff_keys.length === 0
          ? [`pages.${index}: at least one source candidate or handoff is required`]
          : []),
      ]);
      if (sourceErrors.length) return { errors: sourceErrors };
      const map = input.existingMap;
      const enriched = data.pages
        .filter((page) => !map || !findDuplicate(map, page.title))
        .slice(0, pageBudget)
        .map((page) => ({
          title: page.title,
          type: page.type,
          purpose: page.purpose,
          topic: page.topic,
          candidate_references: page.candidate_references,
          evidence: map
            ? aggregateProposalEvidence({
                sourceCandidateIds: page.source_candidate_ids,
                sourceHandoffKeys: page.source_handoff_keys,
                scouts: input.scouts,
                joinableHandoffs: joins,
                title: page.title,
                candidateReferences: page.candidate_references,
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
      hiddenByDecisions = enriched.length - pages.length;
      return { value: pages };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    // Merge input is self-contained scout summaries — the run must not spend
    // tool rounds re-exploring the repository (COD-105 / ADR-0043).
    repositoryAccess: { mode: "none" },
    attribution: { stage: "merge" },
    signal: input.signal,
    onValidationRetry: input.onValidationRetry,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, pages: outcome.value, hiddenByDecisions };
}
