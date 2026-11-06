/**
 * Browser transport for the Consolidation surface (ADR-0015 / ADR-0030).
 *
 * `/api/consolidate` is one endpoint with six operations, called by three
 * unrelated clients: Standard Consolidation, Refresh Areas, and the reader's
 * manual Organize modal.
 *
 * This is its transport, once — named per operation, typed by the answers
 * `consolidate-wire` declares and the route checks itself against, and never
 * throwing (every outcome is an `ActionResult`, so the callers' error banners
 * stay the single failure path). It mirrors `page-refresh-client` /
 * `gen-run-client`: the endpoint lives here, the surfaces above it only
 * decide what to show.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import {
  getJson,
  postJson,
  sharedRead,
  type ActionResult,
} from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { MergeOp, ReparentOp } from "./consolidate-apply";
import type {
  AreaRefreshApplyResult,
  AreaRefreshPreviewResult,
  ConsolidationApplyResult,
  ConsolidationJudgeResult,
  ConsolidationView,
  MarkConsolidatedResult,
} from "./consolidate-wire";
import type { AreaRefreshStrategy } from "./refresh-areas";
import type { NamedNewArea } from "./refresh-areas-service";

const ENDPOINT = "/api/consolidate";

const readConsolidationShared = sharedRead(() =>
  getJson<ConsolidationView>(ENDPOINT),
);

/**
 * Accumulation status and the enriched proposal. The route computes the whole
 * proposal to answer even `status.due`, and the Sidebar's due badge reads it
 * on the same navigation that mounts the Consolidate page, so concurrent
 * readers share one request. A re-read after this client's own write passes
 * `fresh`, so it never joins a read that began before the write landed.
 */
export function readConsolidation(
  options: { fresh?: boolean } = {},
): Promise<ActionResult<ConsolidationView>> {
  return options.fresh
    ? getJson<ConsolidationView>(ENDPOINT)
    : readConsolidationShared();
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
  agent: Partial<AgentSelection>,
  signal?: AbortSignal,
): Promise<ActionResult<ConsolidationJudgeResult>> {
  return postJson<ConsolidationJudgeResult>(
    ENDPOINT,
    { op: "judge", ...agentSelectionBody(agent) },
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
    agent?: Partial<AgentSelection> | null;
  },
  signal?: AbortSignal,
): Promise<ActionResult<AreaRefreshPreviewResult>> {
  return postJson<AreaRefreshPreviewResult>(
    ENDPOINT,
    {
      op: "refresh-areas-preview",
      strategy: input.strategy,
      ...agentSelectionBody(input.agent ?? {}),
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
