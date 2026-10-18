/**
 * Process-owned lifecycle for a Categorization run.
 *
 * The Categorize wiki control used to hold the whole run in `useState`: click
 * the button, navigate away, come back, and the button reads "Categorize wiki"
 * again with no way to tell whether an Agent is still regrouping the forest.
 * The run itself was request-scoped too, so a reload dropped it.
 *
 * The operation — the git precondition, the role migration, the rebalance — is
 * `runCategorization` in `categorize-run`; this module wraps it in the shared
 * `run-store` lifecycle. `pnpm categorize` keeps calling the operation
 * directly, since a CLI run has no navigation to survive.
 *
 * Note on cancellation: the abort signal reaches only the Agent rollup
 * (`category-service`'s `rollUpCategories`). The apply phase runs under
 * `withWikiWrite` with no signal, so cancelling mid-run stops the Agent before
 * anything is written rather than tearing a half-applied forest.
 */

import type { Agent } from "@/lib/agents/agent";
import { appendBoundedStdout } from "@/lib/wiki/runtime/bounded-stdout";
import { runCategorization } from "./categorize-run";
import type { RebalanceResult } from "./category-service";
import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import {
  createRunStore,
  isRunInFlight,
  type RunContext,
  type RunPhase,
  type RunSnapshot,
} from "@/lib/wiki/runtime/run-store";

export type CategorizeRunPhase = RunPhase;

/** The rebalance as the UI consumes it: only the successful shapes. */
export type CategorizeRunResult = Extract<RebalanceResult, { ok: true }>;

/**
 * Agent log ceiling. Matches Planning's `CATEGORY_STDOUT_BYTES` — the same
 * rollup Agent, read the same way.
 */
export const CATEGORIZE_RUN_STDOUT_BYTES = 32 * 1024;

type CategorizeRunDetail = {
  stdout: string;
  result: CategorizeRunResult | null;
};

export type CategorizeRunSnapshot = RunSnapshot<CategorizeRunDetail>;

export { isRunInFlight as isCategorizeRunInFlight };

export type StartCategorizeRunInput = {
  cwd: string;
  wikiDir: string;
  agent: Agent;
  /** Who the run acts for (ADR-0059); the route passes its person's. */
  authority: CallerAuthority;
  git?: GitPort;
};

export type StartCategorizeRunResult =
  | { ok: true; snapshot: CategorizeRunSnapshot }
  /** A run is already in flight for this project; attach to it instead. */
  | { ok: false; snapshot: CategorizeRunSnapshot };

type CategorizeRunner = typeof runCategorization;

function executeWith(runner: CategorizeRunner) {
  return async (
    input: StartCategorizeRunInput,
    ctx: RunContext<CategorizeRunDetail>,
  ): Promise<void> => {
    const run = await runner({
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      agent: input.agent,
      authority: input.authority,
      ...(input.git ? { git: input.git } : {}),
      signal: ctx.signal,
      onChunk: (chunk) => {
        ctx.update((snapshot) => {
          snapshot.stdout = appendBoundedStdout(
            snapshot.stdout,
            chunk,
            CATEGORIZE_RUN_STDOUT_BYTES,
          );
        });
      },
    });
    // Both refusals were 409s on the old synchronous route; as a run they are
    // terminal errors carrying the same message.
    if (!run.ok) {
      ctx.markError(run.message);
      return;
    }
    if (!run.rebalance.ok) {
      ctx.markError(run.rebalance.error);
      return;
    }
    const rebalance = run.rebalance;
    ctx.update((snapshot) => {
      snapshot.result = rebalance;
    });
  };
}

const store = createRunStore<CategorizeRunDetail, StartCategorizeRunInput>({
  kind: "categorize",
  initialDetail: () => ({ stdout: "", result: null }),
  execute: executeWith(runCategorization),
  dispose: (snapshot) => {
    snapshot.stdout = "";
  },
});

export function startCategorizeRun(
  input: StartCategorizeRunInput,
  deps: {
    runner?: CategorizeRunner;
    heartbeatMs?: number;
    now?: () => number;
  } = {},
): StartCategorizeRunResult {
  return store.start(input, {
    heartbeatMs: deps.heartbeatMs,
    now: deps.now,
    ...(deps.runner ? { execute: executeWith(deps.runner) } : {}),
  });
}

export function getCategorizeRun(projectPath: string): CategorizeRunSnapshot | null {
  return store.get(projectPath);
}

export function cancelCategorizeRun(projectPath: string): CategorizeRunSnapshot | null {
  return store.cancel(projectPath);
}

/** Test-only cleanup for the process-global store. */
export function clearCategorizeRuns(projectPath?: string): void {
  store.clear(projectPath);
  store.resetRetention();
}
