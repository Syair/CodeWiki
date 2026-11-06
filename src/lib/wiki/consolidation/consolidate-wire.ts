/**
 * The /api/consolidate HTTP contract (ADR-0015 / ADR-0030): what each of its
 * six operations answers. Types only, built from the same lib types the
 * operations return: the route checks each answer against them
 * (`satisfies`) and `consolidate-client` reads them, so neither side can
 * drift from the other.
 */

import type { DecisionReviewReport } from "@/lib/decisions/report";
import type { CoverageReport } from "@/lib/wiki/coverage/coverage";
import type { ConsolidationStatus, EnrichedProposal } from "./consolidate";
import type { ApplyResults } from "./consolidate-apply";
import type { CandidateVerdict } from "./consolidate-judge";
import type { ConsolidationReviewStatus } from "./consolidate-decisions";
import type { AreaRefreshPreview } from "./refresh-areas-service";
import type { ApplyAreaRefreshResult, AreaRefreshAreaSummary } from "./refresh-areas-apply";

/** What `GET /api/consolidate` answers: accumulation status + enriched proposal. */
export type ConsolidationView = {
  decisionReview?: ConsolidationReviewStatus;
  status: ConsolidationStatus;
  proposal: EnrichedProposal;
};

/** What `{op:"apply"}` answers. `ok` is false when any single op failed. */
export type ConsolidationApplyResult = {
  ok: boolean;
  results: ApplyResults;
  baseline?: number | null;
};

/** What `{op:"judge"}` answers — verdicts keyed by the *move* they judged. */
export type ConsolidationJudgeResult = {
  ok: true;
  verdicts: CandidateVerdict[];
  decision?: DecisionReviewReport;
};

/** What `{op:"mark-consolidated"}` answers. */
export type MarkConsolidatedResult = {
  ok: true;
  baseline: number | null;
  lastConsolidatedAt?: string | null;
};

/** What `{op:"refresh-areas-preview"}` answers. */
export type AreaRefreshPreviewResult = {
  ok: true;
  preview: AreaRefreshPreview;
};

/**
 * The commit's own report, as the route assembles it: what
 * `commitAreaRefresh` applied, plus the Unmapped delta and the Coverage the
 * wiki ended up with.
 */
export type AreaRefreshResult = Omit<ApplyAreaRefreshResult, "map"> & {
  beforeUnmapped: number;
  afterUnmapped: number;
  coverage: CoverageReport["totals"];
  areas: AreaRefreshAreaSummary[];
};

/** What `{op:"refresh-areas-apply"}` answers. */
export type AreaRefreshApplyResult = {
  ok: true;
  result: AreaRefreshResult;
  baseline?: number | null;
};
