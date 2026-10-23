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

import { resolveAgent as resolveAgentImpl } from "@/lib/agents/resolve";
import type { PageType } from "@/lib/wiki/page/schema";
import {
  agentError,
  fail,
  ok,
  type PlanningError,
  type PlanningResult,
} from "./planning-result";
import {
  coverageFromScope,
  getAbortController,
  getState,
  newAbortController,
  patchBatchPage,
  patchState,
  resetState,
  reviveAbortController,
  setError,
  transitionPhase,
  addDraftPage,
  patchDraftPage,
  removeDraftPage,
  type BatchPageState,
} from "./outline-state";
import { runBatch, retryOnePage, type StartBatchOptions } from "./outline-batch";
import { runCategorization } from "@/lib/wiki/coverage/categorize-run";
import {
  buildCoverageReport,
  buildCoverageGraph,
  type CoverageReport,
  type CoverageGraph,
} from "@/lib/wiki/coverage/coverage";
import {
  computeCoveragePlanResult,
  type CoveragePlanResult,
} from "@/lib/wiki/coverage/coverage-result";
import type { WikiTarget } from "@/lib/wiki/runtime/target";
import { createProjectAgentTelemetry } from "@/lib/wiki/runtime/agent-telemetry";
import {
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "./planning-throughput-service";
import {
  refreshProposalBacklog,
  transitionProposals,
} from "./proposal-backlog";
import { cancelScoutAhead, runScoutAhead } from "./scout-ahead";

/* ------------------------------------------------------------------------ */
/* Injected seam — background runners + agent resolution                     */
/* ------------------------------------------------------------------------ */

export type PlanningLifecycleDeps = {
  resolveAgent: typeof resolveAgentImpl;
  runBatch: (opts: StartBatchOptions) => Promise<void>;
  retryOnePage: (opts: Parameters<typeof retryOnePage>[0]) => Promise<void>;
  /** Live Coverage computation (COD-69) — injected so ops test with a stub report. */
  buildCoverage: (target: WikiTarget) => Promise<CoverageReport>;
  /** Live Coverage + graph inputs (COD-94) — for planning-slice construction. */
  buildCoverageGraph: (target: WikiTarget) => Promise<CoverageGraph>;
  runScoutAhead?: typeof runScoutAhead;
  /** The Categorization operation (COD-173) — injected for the Summary retry. */
  runCategorization: typeof runCategorization;
};

const defaultDeps: PlanningLifecycleDeps = {
  resolveAgent: resolveAgentImpl,
  runBatch,
  retryOnePage,
  buildCoverage: buildCoverageReport,
  buildCoverageGraph,
  runScoutAhead,
  runCategorization,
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
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir, agentId, pageIds } = input;
  // One telemetry sink and one capacity pool for the whole approval: generation,
  // and the scout-ahead lane that runs beside it, share both (COD-172).
  const telemetry = createProjectAgentTelemetry({ projectPath: cwd });
  const resolved = await deps.resolveAgent({
    agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: cwd, onCall: telemetry.onCall },
  });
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

  patchState(cwd, {
    batch: seeded,
    runAgent: {
      id: resolved.agent.id,
      model: resolved.agent.model,
      effort: resolved.agent.effort,
    },
  });
  recordPlanningThroughput(cwd, { kind: "approved-pages", count: seeded.length });
  newAbortController(cwd);
  transitionPhase(cwd, "batching");

  const generation = deps.runBatch({
    projectPath: cwd,
    agent: resolved.agent,
    cwd,
    wikiDir,
    telemetry,
  });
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
      agent: resolved.agent,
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
  const resolved = await deps.resolveAgent({
    agentId,
    model: input.model,
    effort: input.effort,
    policy: {
      capacityKey: cwd,
      onCall: createProjectAgentTelemetry({ projectPath: cwd }).onCall,
    },
  });
  if (!resolved.ok) return agentError(resolved);

  const state = getState(cwd);
  if (state.phase !== "summary" && state.phase !== "batching") {
    return fail("conflict", `Cannot retry in phase "${state.phase}".`);
  }
  const page = state.batch.find((p) => p.id === pageId);
  if (!page) return fail("not-found", "Batch page not found");
  if (page.status !== "failed") {
    return fail(
      "conflict",
      `Page is not in "failed" status (currently: ${page.status})`,
    );
  }

  // Ensure the project has a *live* AbortController for the retry, without
  // minting a new run: a single-page retry is work inside this run, and
  // `newAbortController` renews — it aborts the token it replaces and bumps the
  // run identity.
  //
  // Both are wrong here. During `batching` the outgoing token is the exact one
  // `runBatch` captured and threads into every in-flight `generatePage`, so
  // aborting it would SIGTERM the whole queue — the opposite of "retry just
  // this one" — and the same holds for a second retry launched while the first
  // is still generating. In `summary` the token can already be spent (a cancel
  // during batching aborts it), and there `renew`'s identity bump is the
  // damage: the ADR-0036 scout-ahead lane launched at approval outlives the
  // foreground batch by design, and a bumped `runId` supersedes it — its
  // invocations stop being metered (`ownedBy`) and its backlog write lands
  // against a run identity that no longer exists.
  //
  // `reviveAbortController` is the narrow move that covers all three: replace
  // the token only when it is spent, keep the identity, abort nothing.
  reviveAbortController(cwd);
  // A retry may run under a different picked model than the original batch.
  patchState(cwd, {
    runAgent: {
      id: resolved.agent.id,
      model: resolved.agent.model,
      effort: resolved.agent.effort,
    },
  });

  void deps
    .retryOnePage({
      projectPath: cwd,
      pageId,
      agent: resolved.agent,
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
 * Re-run the Category pass for a finished batch whose pass failed (ADR-0032).
 *
 * The failure this exists for is a provider that was busy for the four minutes
 * the rollup needed — the Pages are on disk and correct, only their shelving is
 * missing, and the fix is to ask again. Valid only from `summary`: the run is
 * terminal and stays terminal, so this deliberately does **not** transition
 * back into `categorizing` (that would make a finished run live again, against
 * the phase table's one-way exits) and instead runs to completion inside the
 * request, the same way the wiki-level Categorize control does.
 *
 * `runCategorization` is the whole operation, not just the rollup — the git
 * precondition and the role stamping are as load-bearing on a retry as they are
 * on the first pass.
 */
export async function retryOutlineCategorization(
  input: {
    cwd: string;
    wikiDir: string;
    agentId: string;
    model?: string;
    effort?: string;
    signal?: AbortSignal;
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const { cwd, wikiDir } = input;
  const state = getState(cwd);
  if (state.phase !== "summary") {
    return fail("conflict", `Cannot organize Categories in phase "${state.phase}".`);
  }
  const telemetry = createProjectAgentTelemetry({ projectPath: cwd });
  const resolved = await deps.resolveAgent({
    agentId: input.agentId,
    model: input.model,
    effort: input.effort,
    policy: { capacityKey: cwd, onCall: telemetry.onCall },
  });
  if (!resolved.ok) return agentError(resolved);

  const failed = (message: string): PlanningResult => {
    patchState(cwd, { categoryError: message });
    return fail("conflict", message);
  };

  let run;
  try {
    run = await deps.runCategorization({
      cwd,
      wikiDir,
      agent: resolved.agent,
      // The Summary retry a person clicked in the web app (ADR-0059).
      authority: "human",
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (!run.ok) return failed(run.message);
  if (!run.rebalance.ok) return failed(run.rebalance.error);

  // Landed. Clear the notice, and point "Back to wiki" at a new shelf when the
  // pass minted one — the same landing rule the first pass applies.
  const created =
    run.rebalance.status === "applied" ? run.rebalance.created[0]?.slug : undefined;
  patchState(cwd, {
    categoryError: undefined,
    ...(created ? { doneRedirectSlug: created } : {}),
  });
  await persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "categorize-retry" });
  return ok(cwd);
}

/**
 * Hard cancel for the in-flight run. Behaviour depends on phase (ADR-0011):
 * surveying/outlining abort → error; review discards the draft → idle; batching
 * or categorizing aborts in-flight work → summary. From summary/error it clears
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
    case "batching":
    case "categorizing": {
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
  },
  deps: PlanningLifecycleDeps = defaultDeps,
): Promise<PlanningResult> {
  const state = getState(input.cwd);
  if (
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
  const result = await approveOutline(input, deps);
  if (result.ok) {
    try {
      await transitionProposals(input.wikiDir, input.pageIds, "approve");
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
  const phase = getState(input.cwd).phase;
  if (phase === "review") {
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      status: "cancelled",
      context: "outline-ops",
    });
  }
  const result = cancelOutline({ cwd: input.cwd });
  if (
    phase === "surveying" ||
    phase === "outlining" ||
    phase === "batching" ||
    phase === "categorizing"
  ) {
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      status: "cancelled",
      context: "outline-ops",
    });
  }
  return result;
}

export type CoverageResultOp =
  | { ok: true; result: CoveragePlanResult }
  | { ok: false; error: PlanningError };

/**
 * The actual Coverage delta for a scoped run (COD-73). Recomputes live Coverage
 * and diffs it against the baseline frozen in the run's Planning Scope. Meant to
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
  const coverage = coverageFromScope(state.scope);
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
    recordPlanningThroughput(input.cwd, {
      kind: "coverage-recompute",
      durationMs: Date.now() - coverageStartedAt,
    });
    await persistPlanningThroughput({
      projectPath: input.cwd,
      wikiDir: input.wikiDir,
      context: "outline-ops",
    });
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

  recordPlanningThroughput(input.cwd, {
    kind: "coverage-recompute",
    durationMs: Date.now() - coverageStartedAt,
  });
  await persistPlanningThroughput({
    projectPath: input.cwd,
    wikiDir: input.wikiDir,
    context: "outline-ops",
  });
  return { ok: true, result: computeCoveragePlanResult(coverage, report) };
}
