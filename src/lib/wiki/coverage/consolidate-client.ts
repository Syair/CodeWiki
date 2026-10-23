import type { DecisionReviewReport } from "@/lib/decisions/report";
/**
 * Browser transport for the Consolidation surface (ADR-0015 / ADR-0030).
 *
 * `/api/consolidate` is one endpoint with six operations, and three unrelated
 * clients had each rebuilt it by hand: Standard Consolidation, Refresh Areas,
 * and the reader's manual Organize modal all spelled out the same `fetch`,
 * the same `Content-Type` header, the same `op` discriminator, and their own
 * guesses at the response shape. A route contract change had three places to
 * miss.
 *
 * This is that contract, once — named per operation, typed from the same lib
 * types the route returns, and never throwing (every outcome is an
 * `ActionResult`, so the callers' error banners stay the single failure path).
 * It mirrors `page-refresh-client` / `gen-run-client`: the endpoint and its
 * payload types live here, the surfaces above it only decide what to show.
 */

import {
  getJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type {
  ConsolidationStatus,
  EnrichedProposal,
} from "./consolidate";
import type {
  ApplyResults,
  MergeOp,
  ReparentOp,
} from "./consolidate-apply";
import type { CandidateVerdict } from "./consolidate-judge";
import type { AreaRefreshStrategy } from "@/lib/wiki/freshness/refresh-areas";
import type {
  AreaRefreshPreview,
  NamedNewArea,
} from "@/lib/wiki/freshness/refresh-areas-service";
import type {
  ApplyAreaRefreshResult,
  AreaRefreshAreaSummary,
} from "@/lib/wiki/freshness/refresh-areas-apply";
import type { CoverageReport } from "./coverage";

const ENDPOINT = "/api/consolidate";

/** What `GET /api/consolidate` answers: accumulation status + enriched proposal. */
export type ConsolidationView = {
  decisionReview?: { enabled: boolean; mode: "shadow" | "active"; available: boolean };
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

/** The Agent fields every Agent-backed consolidation op carries. */
export type ConsolidateAgentSelection = {
  agentId: string;
  model?: string;
  effort?: string;
};

/** Empty strings are "unset" in the picker; the route wants them absent. */
function agentBody(agent: ConsolidateAgentSelection) {
  return {
    agentId: agent.agentId || undefined,
    model: agent.model || undefined,
    effort: agent.effort || undefined,
  };
}

export function readConsolidation(
  signal?: AbortSignal,
): Promise<ActionResult<ConsolidationView>> {
  return getJson<ConsolidationView>(ENDPOINT, signal ? { signal } : {});
}

export function applyConsolidationOps(
  ops: { merges?: MergeOp[]; reparents?: ReparentOp[] },
  signal?: AbortSignal,
): Promise<ActionResult<ConsolidationApplyResult>> {
  return postJson<ConsolidationApplyResult>(
    ENDPOINT,
    { op: "apply", ...ops },
    signal ? { signal } : {},
  );
}

export function markConsolidated(
  signal?: AbortSignal,
): Promise<ActionResult<MarkConsolidatedResult>> {
  return postJson<MarkConsolidatedResult>(
    ENDPOINT,
    { op: "mark-consolidated" },
    signal ? { signal } : {},
  );
}

export function judgeConsolidationProposal(
  agent: ConsolidateAgentSelection,
  signal?: AbortSignal,
): Promise<ActionResult<ConsolidationJudgeResult>> {
  return postJson<ConsolidationJudgeResult>(
    ENDPOINT,
    { op: "judge", ...agentBody(agent) },
    signal ? { signal } : {},
  );
}

/**
 * Build a Refresh Areas proposal. The Agent is optional: boundaries are
 * mechanical, and it is invoked only to name a genuinely new Area — so a
 * preview with no Agent selected is a legitimate request the route answers
 * (or refuses with 409) on its own.
 */
export function previewAreaRefreshRequest(
  input: {
    strategy: AreaRefreshStrategy;
    agent?: ConsolidateAgentSelection | null;
  },
  signal?: AbortSignal,
): Promise<ActionResult<AreaRefreshPreviewResult>> {
  return postJson<AreaRefreshPreviewResult>(
    ENDPOINT,
    {
      op: "refresh-areas-preview",
      strategy: input.strategy,
      ...agentBody({
        agentId: input.agent?.agentId ?? "",
        model: input.agent?.model,
        effort: input.agent?.effort,
      }),
    },
    signal ? { signal } : {},
  );
}

/**
 * Commit a reviewed proposal. The `token` is the review gate: the server
 * rechecks it against live source and refuses a proposal the code moved out
 * from under (COD-173).
 */
export function applyAreaRefreshRequest(
  input: {
    strategy: AreaRefreshStrategy;
    token: string;
    names: NamedNewArea[];
    selectedAssignments?: string[];
    selectedNewAreas?: string[];
  },
  signal?: AbortSignal,
): Promise<ActionResult<AreaRefreshApplyResult>> {
  return postJson<AreaRefreshApplyResult>(
    ENDPOINT,
    { op: "refresh-areas-apply", ...input },
    signal ? { signal } : {},
  );
}
