/**
 * The Planning contract: the bounds, vocabularies and record shapes that the
 * deterministic slicer, the Agent-boundary schemas (`outline-schema`,
 * `scout-schema`), the prompts, the Frontier and the machine-local stores
 * must all agree on. It sits below every one of them and imports nothing from
 * Planning, so each participant imports *down* into the contract instead of
 * reaching into another participant.
 */

import { CHARS_PER_TOKEN } from "@/lib/agents/token-usage";
import type { PageType } from "@/lib/wiki/page/schema";

/* ------------------------------------------------------------------------ */
/* Micro-slice bounds (COD-107)                                              */
/* ------------------------------------------------------------------------ */
/*
 * Hard caps on what one scout invocation may see. Rationale: a scout works
 * well on a coherent workflow-sized scope (~a dozen targets); context and
 * edges exist to orient, not to re-grow the scope; and the serialized
 * evidence must stay a small fraction of any Agent's context window so the
 * prompt, retry feedback, and output all fit (a COD-105 scoped allowlist also
 * stays reviewable at this size). These are enforced bounds with tests —
 * never prompt-only guidance.
 */

/** Max seed (target) gap files per Agent-visible micro-slice. */
export const MAX_SLICE_TARGETS = 12;
/** Max one-hop context files kept after ranking (≈2× targets — enough to see
 * every side of a workflow without becoming a second scope). */
export const MAX_SLICE_CONTEXT_FILES = 24;
/** Max import edges serialized into the slice. */
export const MAX_SLICE_EDGES = 80;
/** Max Areas a slice may cross. Mechanical slices carry at most two (one per
 * `area` slice, an Area pair per `boundary` slice), but a frontier Flow group
 * unions the source Areas of every entry it joins — bounded
 * here so slice evidence and the ScoutResult schema stay small. */
export const MAX_SLICE_AREAS = 8;
/** Max retained frontier edges (workflow continuations leaving the slice). */
export const MAX_FRONTIER_EDGES = 40;
/** Max nearby Pages retained in a slice's reusable scout evidence. */
export const MAX_NEARBY_PAGES = 24;
/** Max characters retained for each user-authored page field in scout evidence. */
export const MAX_SCOUT_PAGE_FIELD_CHARS = 256;
/** Ceiling on the serialized evidence payload (seeds + context + edges +
 * brief) — ~8k tokens at {@link CHARS_PER_TOKEN}, well inside every Agent's
 * window. */
export const MAX_SLICE_EVIDENCE_CHARS = 32_000;

/* ------------------------------------------------------------------------ */
/* Scout prompt and cache budgets                                            */
/* ------------------------------------------------------------------------ */

/** Total prompt budget, including fixed instructions and all slice evidence. */
export const MAX_SCOUT_PROMPT_CHARS = MAX_SLICE_EVIDENCE_CHARS;
export const MAX_SCOUT_PROMPT_TOKENS = Math.floor(MAX_SCOUT_PROMPT_CHARS / CHARS_PER_TOKEN);
/** Headroom reserved for fixed scout instructions, targets, and edge lists. */
const SCOUT_PROMPT_HEADROOM_CHARS = 12_000;
/** Total Area/nearby/brief evidence budget before it enters a prompt/cache. */
export const MAX_SCOUT_EVIDENCE_CHARS = MAX_SCOUT_PROMPT_CHARS - SCOUT_PROMPT_HEADROOM_CHARS;
export const MAX_SCOUT_EVIDENCE_TOKENS = Math.floor(MAX_SCOUT_EVIDENCE_CHARS / CHARS_PER_TOKEN);
/** Total on-disk ScoutResult budget. Oversized results are not cached. */
export const MAX_SCOUT_CACHE_CHARS = MAX_SLICE_EVIDENCE_CHARS;
export const MAX_SCOUT_CACHE_TOKENS = Math.floor(MAX_SCOUT_CACHE_CHARS / CHARS_PER_TOKEN);

/** Check both sides of the shared mixed-text budget contract. */
export function withinScoutBudget(value: string, maxChars: number, maxTokens: number): boolean {
  return value.length <= maxChars && Math.ceil(value.length / CHARS_PER_TOKEN) <= maxTokens;
}

/* ------------------------------------------------------------------------ */
/* Page and Scout budgets                                                    */
/* ------------------------------------------------------------------------ */

/** The review-batch sizes the planning queue offers. */
export const PLANNING_BATCH_PRESETS = [8, 16, 24] as const;
export type PlanningBatchPreset = (typeof PLANNING_BATCH_PRESETS)[number];
/** Default reviewable proposed-page budget for a batch (6–10). */
export const DEFAULT_PAGE_BUDGET: PlanningBatchPreset = PLANNING_BATCH_PRESETS[0];
/** The largest review batch, and so the most proposals any one response may carry. */
export const MAX_PAGE_BUDGET: PlanningBatchPreset =
  PLANNING_BATCH_PRESETS[PLANNING_BATCH_PRESETS.length - 1];
/** Slices scouted for a batch nobody sized. */
export const DEFAULT_SCOUT_BUDGET = 8;
/** Ceiling on the slices one Planning request may scout. */
export const MAX_SCOUT_BUDGET = 200;

/* ------------------------------------------------------------------------ */
/* Agent-output limits                                                       */
/* ------------------------------------------------------------------------ */
/*
 * Deliberately explicit at the JSON boundary: prompt wording is advisory,
 * while a retryable schema error is the safe response to an unexpectedly
 * large completion. The values leave room for a few coherent proposals while
 * preventing a single response from turning into an unbounded prompt/cache
 * payload.
 */

export const MAX_OUTLINE_PAGES = MAX_PAGE_BUDGET;
/** A page may cite at most one slice's worth of context files. */
export const MAX_CANDIDATE_REFERENCES = MAX_SLICE_CONTEXT_FILES;

/** How many Features one proposed Page may name: a Page that documents more is an overview of none. */
export const MAX_PAGE_FEATURES = 8;
/** A Feature id is a ULID; the bound only keeps a runaway answer out of state. */
export const MAX_FEATURE_ID_CHARS = 64;
export const MAX_REFERENCE_PATH_CHARS = 1_024;
export const MAX_PROPOSED_TITLE_CHARS = 120;
export const MAX_REFERENCE_SYMBOL_CHARS = 512;
export const MAX_PROPOSED_PAGE_PURPOSE_CHARS = 4_000;
export const MAX_PROPOSED_PAGE_TOPIC_CHARS = 8_000;
/** A scout can return no more pages than the largest review batch. */
export const MAX_SCOUT_CANDIDATES = MAX_OUTLINE_PAGES;
/** Handoffs are bounded independently, but use the same batch-sized budget. */
export const MAX_SCOUT_HANDOFFS = MAX_OUTLINE_PAGES;
/** A candidate can only claim files from one slice's target set. */
export const MAX_SCOUT_FILES = MAX_SLICE_TARGETS;

/* ------------------------------------------------------------------------ */
/* Scout-backed plans                                                        */
/* ------------------------------------------------------------------------ */

/**
 * The plans Scout batches serve: a repository-wide Coverage batch and one
 * Area's batch. They share slices, scouts, the merge and
 * the backlog, and differ only in the Area's jurisdiction — so a Planning
 * scope or prepared run of either kind is asked about through
 * {@link isScoutPlan}, never by naming both kinds.
 */
const SCOUT_PLAN_KINDS = ["batch", "area"] as const;
export type ScoutPlanKind = (typeof SCOUT_PLAN_KINDS)[number];

export function isScoutPlan<T extends { kind: string }>(
  plan: T | null | undefined,
): plan is Extract<T, { kind: ScoutPlanKind }> {
  return plan != null && (SCOUT_PLAN_KINDS as readonly string[]).includes(plan.kind);
}

/* ------------------------------------------------------------------------ */
/* Handoff vocabulary                                   */
/* ------------------------------------------------------------------------ */

/** The non-import channels a Handoff crosses. The Agent schema, the Frontier's
 * stored kinds and the Scout prompt all derive from this one list. */
export const HANDOFF_KINDS = ["http", "queue", "event", "command", "contract"] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];
export const HANDOFF_DIRECTIONS = ["emit", "consume"] as const;
export type HandoffDirection = (typeof HANDOFF_DIRECTIONS)[number];

/** A vocabulary as the `"a"|"b"` alternation a JSON-shape prompt shows. */
export function quotedAlternatives(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join("|");
}

/* ------------------------------------------------------------------------ */
/* Records                                                                   */
/* ------------------------------------------------------------------------ */

/** A Handoff joined across Scout results: who emits and who consumes its key. */
export type HandoffEvidence = {
  key: string;
  kind: HandoffKind;
  emitters: string[];
  consumers: string[];
};

export type NoveltyMatch = {
  pageId: string;
  title: string;
  score: number;
  reason: "title" | "source-overlap";
};

/** Why a proposal exists: the slices, files, Pages and Handoffs it came from. */
export type ProposalEvidence = {
  sourceSliceIds: string[];
  targetFiles: string[];
  nearbyPageIds: string[];
  areaIds: string[];
  handoffs: HandoffEvidence[];
  evidenceHash: string;
  noveltyMatches: NoveltyMatch[];
};

/** Why a reviewer hid a proposal; the store, the wire and the review UI all enumerate this list. */
export const PLANNING_DECISION_REASONS = ["duplicate", "defer", "not-useful"] as const;
export type PlanningDecisionReason = (typeof PLANNING_DECISION_REASONS)[number];

/** One explicit personal Planning decision, as the machine-local store keeps it. */
export type PlanningDecision = {
  key: string;
  title: string;
  type: PageType;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
  evidenceHash: string;
  createdAt: string;
};
