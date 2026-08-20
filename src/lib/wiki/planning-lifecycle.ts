/**
 * Outline-pass operations — the one seam every `/api/outline/*` route dispatches
 * through (COD-48, ADR-0011).
 *
 * Each route used to carry its own guard + state-mutation + spawn orchestration
 * against the `outline-state` singleton; the logic was untestable without the
 * Next.js route machinery. These ops hold that logic instead, so routes shrink
 * to parse → validate → resolve target → call op → map result, and the logic
 * gets a plain vitest surface (drive it with a temp-dir `cwd` and injected
 * `deps`).
 *
 * Contract:
 *   - Every op returns an {@link PlanningResult}: a fresh snapshot on success, or an
 *     {@link PlanningError} with a semantic `code` the route maps to an HTTP status
 *     (`bad-request`→400, `not-found`→404, `conflict`→409, `internal`→500).
 *     HTTP status codes never appear here — that mapping lives at the route.
 *   - The background runners (survey/outline pipeline, the batch, single-page
 *     retry) are injected via {@link PlanningLifecycleDeps}, defaulting to the real
 *     impls. Tests pass synchronous fakes so the fire-and-forget spawn can't
 *     race test teardown. The store itself is imported directly and isolated by
 *     `projectPath` (the temp `cwd`), exactly as `outline-run.test.ts` does.
 */

import {
  resolveAgent as resolveAgentImpl,
  type ResolveAgentResult,
} from "@/lib/agents";
import type { PageType } from "./schema";
import {
  agentError,
  fail,
  ok,
  type PlanningError,
  type PlanningResult,
} from "./planning-result";
import {
  getAbortController,
  getState,
  newAbortController,
  patchBatchPage,
  patchState,
  recordPlanningApprovedPages,
  recordPlanningCoverageRecompute,
  resetState,
  setError,
  transitionPhase,
  addDraftPage,
  patchDraftPage,
  removeDraftPage,
  type BatchPageState,
} from "./outline-state";
import { runBatch, retryOnePage, type StartBatchOptions } from "./outline-batch";
import {
  buildCoverageReport,
  buildCoverageGraph,
  type CoverageReport,
  type CoverageGraph,
} from "./coverage";
import {
  computeCoveragePlanResult,
  type CoveragePlanResult,
} from "./coverage-result";
import type { WikiTarget } from "./target";
import { persistPlanningThroughput } from "./planning-throughput-service";
import {
  refreshProposalBacklog,
  updateProposalBacklogStatus,
} from "./proposal-backlog";
import { cancelScoutAhead, startScoutAhead } from "./scout-ahead";
import { activeCoverageCampaignAgent } from "./coverage-campaign-agent";
import {
  claimCampaignProposalGeneration,
  CoverageCampaignProposalError,
  releaseCampaignProposalGeneration,
} from "./coverage-campaign-proposals";
import {
  incrementCoverageCampaignStaleRequeued,
  refreshCoverageCampaign,
  resumeCoverageCampaignForApproval,
  stopCoverageCampaign,
} from "./coverage-campaign-store";

/* ------------------------------------------------------------------------ */
/* Injected seam — background runners + agent resolution                     */
/* ------------------------------------------------------------------------ */

export type PlanningLifecycleDeps = {
  resolveAgent: (
    agentId: string,
    model?: string,
    effort?: string,
  ) => Promise<ResolveAgentResult>;
  runBatch: (opts: StartBatchOptions) => Promise<void>;
  retryOnePage: (opts: Parameters<typeof retryOnePage>[0]) => Promise<void>;
  /** Live Coverage computation (COD-69) — injected so ops test with a stub report. */
  buildCoverage: (target: WikiTarget) => Promise<CoverageReport>;
  /** Live Coverage + graph inputs (COD-94) — for planning-slice construction. */
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  runScoutAhead?: typeof startScoutAhead;
  claimCampaignGeneration?: typeof claimCampaignProposalGeneration;
  releaseCampaignGeneration?: typeof releaseCampaignProposalGeneration;
};

const defaultDeps: PlanningLifecycleDeps = {
  resolveAgent: resolveAgentImpl,
  runBatch,
  retryOnePage,
  buildCoverage: buildCoverageReport,
  buildCoverageGraph,
  runScoutAhead: startScoutAhead,
};

/* ------------------------------------------------------------------------ */
/* Edit action — the one structured op input. The Zod schema that validates  */
/* the wire body stays in the /edit route; this is its narrowed domain type. */
/* ------------------------------------------------------------------------ */

export type EditAction =
  | { op: "rename"; id: string; title: string }
  | { op: "delete"; id: string }
  | { op: "update"; id: string; purpose?: string; topic?: string; type?: PageType }
  | { op: "add"; title: string; type: PageType; topic: string; purpose: string };

/* ------------------------------------------------------------------------ */
/* Operations                                                                */
/* ------------------------------------------------------------------------ */





/**
 * Accept the chosen subset of draft pages, seed the batch queue, move to
 * `batching`, and kick off the bounded-concurrency runner. Valid from `review`.
 */
export async function approveOutline(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    pageIds: string[];
    campaignId?: string;
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir, agentId, pageIds } = input;
  const resolved = await deps.resolveAgent(agentId, input.model, input.effort);
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "review") {
    return fail("conflict", `Cannot approve in phase "${state.phase}".`);
  }

  const wanted = new Set(pageIds);
  // COD-71: for an Area plan, seed each page with the Area overview's id as its
  // forest parent so it generates as a child of the Area.
  const parent = state.scope?.kind === "area" ? state.scope.parentId ?? undefined : undefined;
  const seeded: BatchPageState[] = state.draftPages
    .filter((p) => wanted.has(p.id))
    .map((p) => {
      const planningBrief =
        state.preparedRun?.kind === "batch" || state.preparedRun?.kind === "area"
          ? state.preparedRun.slices.find((slice) =>
              p.evidence?.sourceSliceIds.includes(slice.id),
            )?.planningBrief ?? state.preparedRun.brief.text
          : state.preparedRun?.kind === "discovery"
            ? state.preparedRun.brief.text
            : undefined;
      return {
        id: p.id,
        title: p.title,
        type: p.type,
        topic: p.topic,
        purpose: p.purpose,
        candidate_references: p.candidate_references,
        area_files: p.area_files,
        evidence: p.evidence,
        planningBrief,
        status: "queued",
        stdout: "",
        attempts: 0,
        ...(parent ? { parent } : {}),
      };
    });
  if (seeded.length === 0) {
    return fail("bad-request", "No matching draft pages to approve");
  }

  const expectedCampaignId = input.campaignId ?? state.runAgent?.campaignId;
  if (expectedCampaignId) await refreshCoverageCampaign(wikiDir);

  const resumed = expectedCampaignId
    ? await resumeCoverageCampaignForApproval(wikiDir, Date.now(), expectedCampaignId)
    : null;
  if (expectedCampaignId && (!resumed || resumed.id !== expectedCampaignId || resumed.status !== "running")) {
    return fail("conflict", "Coverage campaign is no longer active.");
  }
  const generationAgent = await activeCoverageCampaignAgent(resolved.agent, {
    cwd,
    wikiDir,
    expectedCampaignId,
  });

  patchState(cwd, {
    batch: seeded,
    runAgent: {
      id: generationAgent.id,
      model: generationAgent.model,
      effort: generationAgent.effort,
      ...(expectedCampaignId ? { campaignId: expectedCampaignId } : {}),
    },
  });
  recordPlanningApprovedPages(cwd, seeded.length);
  newAbortController(cwd);
  transitionPhase(cwd, "batching");

  const generation = deps.runBatch({ projectPath: cwd, agent: generationAgent, cwd, wikiDir });
  void generation.catch((err) => {
      console.error("[outline-ops] batch runner crashed:", err);
      setError(cwd, err instanceof Error ? err.message : String(err));
    });
  const prepared = state.preparedRun;
  if (
    deps.runScoutAhead &&
    (prepared?.kind === "batch" || prepared?.kind === "area") &&
    prepared.aheadSlices &&
    prepared.aheadSlices.length > 0
  ) {
    void deps.runScoutAhead({
      projectPath: cwd,
      agent: generationAgent,
      cwd,
      wikiDir,
      slices: prepared.aheadSlices,
      pageBudget: prepared.pageBudget,
      generation,
    }).catch((error) => {
      console.error("[outline-ops] scout-ahead failed (non-fatal):", error);
    });
  }

  return ok(cwd);
}

/**
 * Re-run one failed batch page in place. Valid from `summary` (the usual case
 * after a partial failure) or `batching`.
 */
export async function retryOutlinePage(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    pageId: string;
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir, agentId, pageId } = input;
  const resolved = await deps.resolveAgent(agentId, input.model, input.effort);
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "summary" && state.phase !== "batching") {
    return fail("conflict", `Cannot retry in phase "${state.phase}".`);
  }
  const page = state.batch.find((p) => p.id === pageId);
  if (!page) return fail("not-found", "Batch page not found");
  const expectedCampaignId = state.runAgent?.campaignId;
  if (expectedCampaignId) {
    const campaign = await refreshCoverageCampaign(wikiDir);
    if (!campaign || campaign.id !== expectedCampaignId || campaign.status !== "running") {
      return fail("conflict", "Coverage campaign is no longer active.");
    }
  }
  if (page.status !== "failed") {
    return fail(
      "conflict",
      `Page is not in "failed" status (currently: ${page.status})`,
    );
  }

  // Ensure the project has a *live* AbortController for the retry run — but
  // never mint one over a controller something else is still running under.
  // `newAbortController` aborts the one it replaces, and during `batching` that
  // is the exact controller `runBatch` captured and threads into every in-flight
  // `generatePage`: minting here would SIGTERM every running page and drop the
  // whole queue, which is the opposite of "retry just this one". The same holds
  // for a second retry launched while the first is still generating.
  const live = getAbortController(cwd);
  if (!live || live.signal.aborted) newAbortController(cwd);
  // A retry may run under a different picked model than the original batch,
  // while retaining the original campaign provenance and hard envelope.
  const retryAgent = await activeCoverageCampaignAgent(resolved.agent, {
    cwd,
    wikiDir,
    expectedCampaignId,
  });
  patchState(cwd, {
    runAgent: {
      id: retryAgent.id,
      model: retryAgent.model,
      effort: retryAgent.effort,
      ...(expectedCampaignId ? { campaignId: expectedCampaignId } : {}),
    },
  });

  void deps
    .retryOnePage({
      projectPath: cwd,
      pageId,
      agent: retryAgent,
      cwd,
      wikiDir,
    })
    .catch((err) => {
      console.error(`[outline-ops] retry of "${pageId}" crashed:`, err);
      patchBatchPage(cwd, pageId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        finishedAt: new Date().toISOString(),
      });
    });

  return ok(cwd);
}

/**
 * Hard cancel for the in-flight run. Behaviour depends on phase (ADR-0011):
 * surveying/outlining abort → error; review discards the draft → idle; batching
 * aborts in-flight + drops queued → summary. From summary/error it clears
 * the finished run → idle so the Plan page can start again. Idle is a no-op.
 * Never fails.
 */
export function cancelOutline(input: { cwd: string }): PlanningResult {
  const { cwd } = input;
  cancelScoutAhead(cwd);
  const state = getState(cwd);

  switch (state.phase) {
    case "surveying":
    case "outlining": {
      getAbortController(cwd)?.abort();
      setError(cwd, "Cancelled");
      return ok(cwd);
    }
    case "review": {
      // No background work; just discard the draft.
      resetState(cwd);
      return ok(cwd);
    }
    case "batching": {
      getAbortController(cwd)?.abort();
      for (const p of getState(cwd).batch) {
        if (p.status === "queued" || p.status === "running") {
          patchBatchPage(cwd, p.id, {
            status: "failed",
            error: "Cancelled by user",
            finishedAt: new Date().toISOString(),
          });
        }
      }
      // runBatch will see the abort and self-transition to summary, but if it
      // hasn't yet, force the move so the UI updates immediately.
      transitionPhase(cwd, "summary");
      return ok(cwd);
    }
    case "summary":
    case "error": {
      resetState(cwd);
      return ok(cwd);
    }
    default:
      return ok(cwd);
  }
}

/**
 * Mutate the draft outline (rename / delete / update / add). Valid from
 * `review` only. The wire body is Zod-validated at the route; `action` is the
 * narrowed result.
 */
export function editOutline(input: { cwd: string; action: EditAction }): PlanningResult {
  const { cwd, action } = input;
  const state = getState(cwd);
  if (state.phase !== "review") {
    return fail("conflict", `Cannot edit outline in phase "${state.phase}"`);
  }

  switch (action.op) {
    case "rename": {
      if (!patchDraftPage(cwd, action.id, { title: action.title })) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "delete": {
      if (!removeDraftPage(cwd, action.id)) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "update": {
      const patch: { purpose?: string; topic?: string; type?: PageType } = {};
      if (action.purpose !== undefined) patch.purpose = action.purpose;
      if (action.topic !== undefined) patch.topic = action.topic;
      if (action.type !== undefined) patch.type = action.type;
      if (!patchDraftPage(cwd, action.id, patch)) {
        return fail("not-found", "Page not found");
      }
      break;
    }
    case "add": {
      addDraftPage(cwd, {
        origin: "user",
        title: action.title,
        type: action.type,
        purpose: action.purpose,
        topic: action.topic,
        candidate_references: [],
      });
      break;
    }
  }

  return ok(cwd);
}


export async function approveOutlineWithBacklog(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    pageIds: string[];
    campaignId?: string;
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const state = getState(input.cwd);
  if (
    !input.campaignId &&
    state.phase === "review" &&
    (state.preparedRun?.kind === "batch" || state.preparedRun?.kind === "area")
  ) {
    try {
      const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
      const refreshed = await refreshProposalBacklog({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        map: graph.map,
        liveGapFiles: graph.report.gaps.map((gap) => gap.path),
        slices: state.preparedRun.slices,
        decisions: state.planningDecisions,
        ...(state.scope?.kind === "area" && state.scope.parentId
          ? { forcedParentByArea: { [state.scope.parentId]: state.scope.parentId } }
          : {}),

      });
      const byId = new Map(refreshed.map((entry) => [entry.id, entry]));
      const invalid = input.pageIds.filter((id) => {
        const entry = byId.get(id);
        return entry && entry.status !== "ready" && entry.status !== "approved";
      });
      if (invalid.length > 0) {
        return fail(
          "conflict",
          `${invalid.length} proposal${invalid.length === 1 ? " is" : "s are"} no longer fresh. Replan before generation.`,
        );
      }
    } catch (error) {
      console.error("[outline-ops] failed to recheck proposal backlog:", error);
      return fail("internal", "Could not refresh Planning evidence before generation.");
    }
  }
  let claimedCampaignIds: string[] | null = null;
  if (input.campaignId) {
    try {
      const claim = await (deps.claimCampaignGeneration ?? claimCampaignProposalGeneration)({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        campaignId: input.campaignId,
        proposalIds: input.pageIds,
      });
      claimedCampaignIds = claim.claimedIds;
      if (claim.staleIds.length > 0) {
        try {
          await incrementCoverageCampaignStaleRequeued(
            input.wikiDir,
            claim.staleIds.length,
            Date.now(),
            input.campaignId,
          );
        } catch (error) {
          console.error("[outline-ops] failed to record stale campaign proposals:", error);
        }
      }
    } catch (error) {
      if (error instanceof CoverageCampaignProposalError && error.staleIds.length > 0) {
        await incrementCoverageCampaignStaleRequeued(
          input.wikiDir,
          error.staleIds.length,
          Date.now(),
          input.campaignId,
        ).catch((counterError) => {
          console.error("[outline-ops] failed to record stale campaign proposals:", counterError);
        });
      }
      const code =
        error instanceof CoverageCampaignProposalError &&
        (error.code === "bad-request" || error.code === "conflict")
          ? error.code
          : "internal";
      return fail(
        code,
        error instanceof Error
          ? error.message
          : "Could not claim reviewed campaign proposals before generation.",
      );
    }
  }
  const generationInput = claimedCampaignIds
    ? { ...input, pageIds: claimedCampaignIds }
    : input;
  let result: PlanningResult;
  try {
    result = await approveOutline(generationInput, deps);
  } catch (error) {
    if (input.campaignId && claimedCampaignIds) {
      await (deps.releaseCampaignGeneration ?? releaseCampaignProposalGeneration)({
        wikiDir: input.wikiDir,
        campaignId: input.campaignId,
        proposalIds: claimedCampaignIds,
      }).catch((rollbackError) => {
        console.error("[outline-ops] failed to roll back generation claim:", rollbackError);
      });
    }
    throw error;
  }
  if (!result.ok) {
    if (input.campaignId && claimedCampaignIds) {
      await (deps.releaseCampaignGeneration ?? releaseCampaignProposalGeneration)({
        wikiDir: input.wikiDir,
        campaignId: input.campaignId,
        proposalIds: claimedCampaignIds,
      }).catch((rollbackError) => {
        console.error("[outline-ops] failed to roll back generation claim:", rollbackError);
      });
    }
    return result;
  }
  // Campaign claims are already atomically marked `generating`; writing
  // `approved` after runBatch starts would race the runner and erase that state.
  if (!input.campaignId) {
    try {
      await updateProposalBacklogStatus(input.wikiDir, input.pageIds, "approved");
    } catch (error) {
      console.error("[outline-ops] failed to mark proposal backlog approved:", error);
    }
  }
  return result;
}

/** Production cancel adapter that records a terminal cancellation before a
 * review reset can discard the ephemeral run state. */
export async function cancelOutlineWithThroughput(input: {
  cwd: string;
  wikiDir: string;
}): Promise<PlanningResult> {
  try {
    await stopCoverageCampaign(input.wikiDir, "cancelled");
  } catch (error) {
    console.error("[outline-ops] failed to stop Coverage campaign:", error);
  }
  const phase = getState(input.cwd).phase;
  if (phase === "review") {
    try {
      await persistPlanningThroughput({
        projectPath: input.cwd,
        wikiDir: input.wikiDir,
        status: "cancelled",
      });
    } catch (error) {
      console.error("[outline-ops] failed to persist cancelled run throughput:", error);
    }
  }
  const result = cancelOutline({ cwd: input.cwd });
  if (phase === "surveying" || phase === "outlining" || phase === "batching") {
    try {
      await persistPlanningThroughput({
        projectPath: input.cwd,
        wikiDir: input.wikiDir,
        status: "cancelled",
      });
    } catch (error) {
      console.error("[outline-ops] failed to persist cancelled run throughput:", error);
    }
  }
  return result;
}

export type CoverageResultOp =
  | { ok: true; result: CoveragePlanResult }
  | { ok: false; error: PlanningError };

/**
 * The actual Coverage delta for a scoped run (COD-73). Recomputes live Coverage
 * and diffs it against the run's snapshotted `coverageScope` baseline. Meant to
 * be called once the batch is terminal (the Summary view), and again after a
 * retry — it is a fresh read each time, never cached, so it always reflects the
 * pages currently on disk. 400 if the run wasn't launched from Coverage.
 */
export async function coveragePlanResult(
  input: { cwd: string; wikiDir: string },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<CoverageResultOp> {
  const coverageStartedAt = Date.now();
  const state = getState(input.cwd);
  const coverage =
    state.scope?.kind === "batch" || state.scope?.kind === "area"
      ? state.scope.coverage
      : state.coverageScope;
  if (!coverage) {
    return {
      ok: false,
      error: {
        code: "bad-request",
        message: "This run was not launched from Coverage — no target scope to measure.",
      },
    };
  }

  let report: CoverageReport;
  try {
    report = await deps.buildCoverage({ cwd: input.cwd, wikiDir: input.wikiDir });
  } catch (err) {
    recordPlanningCoverageRecompute(input.cwd, Date.now() - coverageStartedAt);
    try {
      await persistPlanningThroughput({ projectPath: input.cwd, wikiDir: input.wikiDir });
    } catch (error) {
      console.error("[outline-ops] failed to persist Coverage throughput:", error);
    }
    return {
      ok: false,
      error: {
        code: "internal",
        message: `Failed to compute Coverage: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    };
  }

  recordPlanningCoverageRecompute(input.cwd, Date.now() - coverageStartedAt);
  try {
    await persistPlanningThroughput({ projectPath: input.cwd, wikiDir: input.wikiDir });
  } catch (error) {
    console.error("[outline-ops] failed to persist Coverage throughput:", error);
  }
  return { ok: true, result: computeCoveragePlanResult(coverage, report) };
}
