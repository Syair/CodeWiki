/**
 * Process-owned lifecycle for a Page generation run (COD-195).
 *
 * Generation used to live entirely in the browser: `useGeneration` held the
 * whole run as React state fed by an SSE reader, so unmounting the modal threw
 * the progress away with nothing to reattach to — and because the route bound
 * its abort to `req.signal`, a closed tab SIGTERMed the agent mid-write.
 *
 * Lifecycle, retention, cancellation and identity gating come from
 * `run-store`; what is specific to generation is here: the target being
 * produced, and the fold from GenEvents into the `GenProgress` the modals
 * already render. That fold is the *same* pure `reduceGenEvent` the streaming
 * client used, so no rendering surface had to learn a second vocabulary.
 *
 * Page publication still goes through `generatePage`/`regeneratePage`.
 *
 * One run per project. Generation is a one-agent-at-a-time operation for a
 * given codebase — every surface that starts one runs a single Page — so a
 * second start against a busy project is refused and handed the in-flight
 * snapshot to attach to.
 */

import { appendBoundedStdout } from "@/lib/wiki/runtime/bounded-stdout";
import {
  genErrorMessage,
  INITIAL_GEN_PROGRESS,
  reduceGenEvent,
  type GenEvent,
  type GenProgress,
} from "./gen-events";
import { generatePage } from "./generate-page";
import {
  isGenRunInFlight,
  type GenRunPhase,
  type GenRunSnapshot,
  type GenRunTarget,
} from "./gen-run-snapshot";
import { regeneratePage } from "./regenerate-page";
import { createRunStore, type RunContext } from "@/lib/wiki/runtime/run-store";
import type { Agent } from "@/lib/agents/agent";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";

export type { GenRunPhase, GenRunSnapshot, GenRunTarget };
export { isGenRunInFlight };

/**
 * Retained agent output ceiling. Matches `OUTLINE_STDOUT_BYTES`: a generation
 * log and a Planning log are read in the same places and should truncate the
 * same way. `reduceGenEvent` concatenates without a ceiling because its
 * original consumer was a short-lived component; a retained snapshot polled
 * over HTTP needs the bound.
 */
export const GEN_RUN_STDOUT_BYTES = 64 * 1024;

/** The generation-specific half of the snapshot. */
type GenRunDetail = {
  target: GenRunTarget;
  progress: GenProgress;
};

/**
 * Fold one event with the shared reducer, then re-apply the byte ceiling to
 * whatever the reducer appended. Only an append is clamped: `cancelled` resets
 * progress wholesale, and clamping a reset would resurrect the log it cleared.
 */
export function foldGenEvent(current: GenProgress, ev: GenEvent): GenProgress {
  const next = reduceGenEvent(current, ev);
  if (
    next.stdout.length <= current.stdout.length ||
    !next.stdout.startsWith(current.stdout)
  ) {
    return next;
  }
  return {
    ...next,
    stdout: appendBoundedStdout(
      current.stdout,
      next.stdout.slice(current.stdout.length),
      GEN_RUN_STDOUT_BYTES,
    ),
  };
}

export type StartGenRunInput = {
  cwd: string;
  wikiDir: string;
  agent: Agent;
  target: GenRunTarget;
  /** Who the run acts for (ADR-0059), passed to the generation it starts. */
  authority: CallerAuthority;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), which only a
   * regeneration can use. Threaded to whichever operation runs, so a create
   * refuses it rather than dropping it, and never kept on the run's snapshot:
   * it is authority data for this one call.
   */
  confirmation?: MissingEvidenceConfirmation;
};

/** The generation pipeline, injectable so tests drive events by hand. */
export type GenRunner = (
  input: StartGenRunInput,
  hooks: { abortSignal: AbortSignal; onEvent: (event: GenEvent) => void },
) => Promise<unknown>;

const defaultRunner: GenRunner = (input, hooks) => {
  const shared = {
    agent: input.agent,
    topic: input.target.topic,
    type: input.target.type,
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    provenance: input.target.provenance ?? undefined,
    parent: input.target.parent,
    abortSignal: hooks.abortSignal,
    onEvent: hooks.onEvent,
    // To both operations: a create refuses a confirmation itself (ADR-0059),
    // so a caller that skipped the route's check is refused, never ignored.
    ...(input.confirmation ? { confirmation: input.confirmation } : {}),
  };
  // Two operations, chosen the same way the SSE route chooses them (COD-174):
  // naming a slug is a request to replace that Page.
  return input.target.overwriteSlug
    ? regeneratePage({
        ...shared,
        slug: input.target.overwriteSlug,
        reformat: input.target.reformat,
      })
    : generatePage({
        ...shared,
        // Auto-file ad-hoc pages into the forest (ADR-0015) only when the
        // caller named no explicit parent.
        autoFileParent: input.target.parent === undefined,
      });
};

function executeWith(runner: GenRunner) {
  return async (
    input: StartGenRunInput,
    ctx: RunContext<GenRunDetail>,
  ): Promise<void> => {
    await runner(input, {
      abortSignal: ctx.signal,
      onEvent: (event) => {
        ctx.update((snapshot) => {
          snapshot.progress = foldGenEvent(snapshot.progress, event);
        });
        // The pipeline reports failure through an event and then returns
        // normally, so the store cannot infer it from a thrown error. A
        // Checkout refusal (ADR-0059) is one such event: its wording marks
        // the run, and the fold above keeps the refusal on the progress.
        if (event.kind === "error") ctx.markError(genErrorMessage(event));
      },
    });
  };
}

const store = createRunStore<GenRunDetail, StartGenRunInput>({
  kind: "gen",
  initialDetail: (input) => ({
    target: { ...input.target },
    progress: { ...INITIAL_GEN_PROGRESS, phase: "spawning" },
  }),
  execute: executeWith(defaultRunner),
  onTerminal: (snapshot) => {
    // A thrown failure never reached the fold; reflect it so a client reading
    // only `progress` still sees the error.
    if (snapshot.phase !== "error" || snapshot.progress.phase === "error") return;
    snapshot.progress = {
      ...snapshot.progress,
      phase: "error",
      errorMessage: snapshot.progress.errorMessage ?? snapshot.error ?? null,
    };
  },
  dispose: (snapshot) => {
    snapshot.progress = { ...snapshot.progress, stdout: "" };
  },
});

export type StartGenRunResult =
  | { ok: true; snapshot: GenRunSnapshot }
  /** A run is already in flight for this project; attach to it instead. */
  | { ok: false; snapshot: GenRunSnapshot };

export function startGenRun(
  input: StartGenRunInput,
  deps: {
    runner?: GenRunner;
    heartbeatMs?: number;
    now?: () => number;
  } = {},
): StartGenRunResult {
  return store.start(input, {
    heartbeatMs: deps.heartbeatMs,
    now: deps.now,
    ...(deps.runner ? { execute: executeWith(deps.runner) } : {}),
  });
}

export function getGenRun(projectPath: string): GenRunSnapshot | null {
  return store.get(projectPath);
}

export function cancelGenRun(projectPath: string): GenRunSnapshot | null {
  return store.cancel(projectPath);
}

/** Test-only cleanup for the process-global store. */
export function clearGenRuns(projectPath?: string): void {
  store.clear(projectPath);
  store.resetRetention();
}
