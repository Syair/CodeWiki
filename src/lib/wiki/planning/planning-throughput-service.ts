/**
 * The planning-throughput operation (COD-181).
 *
 * Throughput has three concerns that used to be spread across the callers:
 * mutating the in-memory run state, inferring the terminal status of a run,
 * and persisting the run summary to history. Every caller reimplemented the
 * last two — eight three-line forwarders in `outline-state.ts` that each did
 * `getState` → `record*` → `updatedAt`, and seven copies of the same
 * `try { persist } catch { console.error }` block.
 *
 * Here they are one thing. Callers report a *named event*; this module decides
 * what that means for the run's counters, whether the run is finished, and
 * what happens when history cannot be written.
 */

import { getState, patchState, terminalPlanningThroughput } from "./outline-state";
import {
  recordApprovedPages,
  recordCoverageRecompute,
  recordGroupedGeneration,
  recordInvocation,
  recordPreparation,
  recordScoutCacheResult,
  recordSpeculativePlanning,
  recordValidationRetry,
  type PlanningInvocationRecord,
  type PlanningRunStatus,
  type PlanningRunSummary,
  type PlanningThroughput,
} from "./planning-throughput";
import { upsertPlanningRunHistory } from "./planning-throughput-history";

/** How many previous runs the Summary's recent-runs list shows. */
export const RECENT_PLANNING_RUNS = 5;

/**
 * Everything a planning run can report about its own throughput. Closed on
 * purpose: a new measurement is a new variant here plus one arm below, not
 * another forwarder somewhere else.
 */
export type PlanningThroughputEvent =
  | { kind: "preparation"; durationMs: number }
  | { kind: "coverage-recompute"; durationMs: number }
  | { kind: "scout-cache"; result: "hit" | "miss" }
  | { kind: "invocation"; record: PlanningInvocationRecord }
  | { kind: "validation-retry" }
  | { kind: "approved-pages"; count: number }
  | { kind: "grouped-generation"; pages: number }
  | {
      kind: "speculation";
      agentCalls?: number;
      cacheHits?: number;
      discarded?: number;
      hiddenMs?: number;
      foregroundWaitSavedMs?: number;
    };

/** Pure event → counter mapping, so ordering can be tested without a run. */
export function applyPlanningThroughputEvent(
  throughput: PlanningThroughput,
  event: PlanningThroughputEvent,
): void {
  switch (event.kind) {
    case "preparation":
      recordPreparation(throughput, event.durationMs);
      return;
    case "coverage-recompute":
      recordCoverageRecompute(throughput, event.durationMs);
      return;
    case "scout-cache":
      recordScoutCacheResult(throughput, event.result);
      return;
    case "invocation":
      recordInvocation(throughput, event.record);
      return;
    case "validation-retry":
      recordValidationRetry(throughput);
      return;
    case "approved-pages":
      recordApprovedPages(throughput, event.count);
      return;
    case "grouped-generation":
      recordGroupedGeneration(throughput, event.pages);
      return;
    case "speculation":
      recordSpeculativePlanning(throughput, event);
      return;
  }
}

/**
 * Report one named throughput event against a project's live planning run.
 * Touching the run also freshens `updatedAt`, which is what the reader polls.
 */
export function recordPlanningThroughput(
  projectPath: string,
  event: PlanningThroughputEvent,
): void {
  const state = getState(projectPath);
  applyPlanningThroughputEvent(state.throughput, event);
  state.updatedAt = new Date().toISOString();
}

/**
 * Which terminal status a run that did not name one has reached. "Cancelled"
 * arrives two ways — the lifecycle sets `errorMessage`, or every page in the
 * batch failed with the per-page cancellation error — and both are the user
 * stopping the run, not a failure of it.
 */
export function inferPlanningRunStatus(
  projectPath: string,
): Exclude<PlanningRunStatus, "running"> {
  const state = getState(projectPath);
  if (state.errorMessage === "Cancelled") return "cancelled";
  if (state.phase === "error") return "failed";
  if (
    state.batch.length > 0 &&
    state.batch.every(
      (page) => page.status === "failed" && page.error === "Cancelled by user",
    )
  ) {
    return "cancelled";
  }
  return "completed";
}

/**
 * Close out a run: summarize it, stamp it on the state, and append it to the
 * durable history.
 *
 * The failure policy lives here rather than at each call site. History is a
 * derived record of runs the user already saw complete, so a write failure must
 * not fail the planning operation that reported it — it is logged and the
 * summary still returns. Every caller made that same choice by hand; now the
 * choice has one home and a `context` tag so the log still says who reported.
 */
export async function persistPlanningThroughput(input: {
  projectPath: string;
  wikiDir: string;
  status?: Exclude<PlanningRunStatus, "running">;
  /** Log tag identifying the reporting operation, e.g. "outline-batch". */
  context: string;
}): Promise<PlanningRunSummary> {
  const summary = terminalPlanningThroughput(
    input.projectPath,
    input.status ?? inferPlanningRunStatus(input.projectPath),
  );
  try {
    const history = await upsertPlanningRunHistory(input.wikiDir, summary);
    // The run that just closed is already the headline summary, so the list
    // beside it is the *previous* runs. Stamped on the state here — the one
    // moment history changes — so the state poll never re-reads the file.
    patchState(input.projectPath, {
      runHistory: history
        .filter((run) => run.runId !== summary.runId)
        .slice(0, RECENT_PLANNING_RUNS),
    });
  } catch (error) {
    console.error(
      `[${input.context}] failed to persist Planning throughput history:`,
      error,
    );
  }
  return summary;
}
