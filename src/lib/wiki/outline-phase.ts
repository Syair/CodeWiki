/**
 * The outline pass's phase vocabulary and its legal transitions — the pure,
 * globals-free core of the state machine (COD-48, ADR-0011).
 *
 * `outline-state.ts` holds the live per-project state behind a `globalThis`
 * singleton; this module holds only the *rules*: which phases exist, which
 * `from → to` moves are legal, and which phases are terminal. Keeping it pure
 * makes the transition table unit-testable without touching the store, and
 * gives `transitionPhase` (the store) and the ops (`planning-ops.ts`) one source
 * of truth for legality — before this the legal `from` set was an `expectedFrom`
 * array copied into nine `transitionPhase` call sites.
 */

export type OutlinePhase =
  | "idle"
  | "surveying"
  | "outlining"
  | "review"
  | "batching"
  | "categorizing"
  | "summary"
  | "error";

/**
 * Legal phase transitions: a `from → to` move is allowed iff `to` is listed in
 * `ALLOWED[from]`. This table describes exactly the moves `transitionPhase` is
 * asked to make — every edge below has a caller, and every caller's move is
 * below (COD-48). The edges, by origin:
 *
 *   - idle → surveying         start (`planning-ops`, always straight after
 *                              `resetState`, so a run's first move is from a
 *                              fresh `idle` and never from the phase it rested
 *                              in — which is why no other phase reaches
 *                              `surveying`)
 *   - surveying → outlining    survey pass completes
 *   - surveying → summary      the scope resolved to no gaps, so there is
 *                              nothing to outline
 *   - outlining → review       outline pass / area bootstrap completes
 *   - outlining → summary      the pass produced no proposals
 *   - review → outlining       re-propose, and the warm-queue start that seeds
 *                              a review directly from the backlog
 *   - review → batching        approve
 *   - review → idle            cancel (discard the draft) — the only cancel
 *                              that is a *table* move; every other cancel
 *                              either resets the store or ends in `error`
 *   - batching → categorizing  generated roots need Category reconciliation
 *   - batching → summary       batch completes without Category reconciliation
 *   - categorizing → summary   navigation organization completes, or is cancelled
 *   - error → outlining        re-propose from a failed outline pass — only when
 *                              the recorded `errorPhase` is pre-publication
 *                              (`isPrePublicationPhase`); the op enforces this
 *
 * **`error` is an out-of-band edge and is deliberately absent from the table.**
 * A run reaches it only through `setError`, which bypasses `transitionPhase`
 * entirely: a failure has to land from *any* phase, including one whose legal
 * targets are exhausted, and it must never be silently dropped because the
 * table refused it. So `canTransition(x, "error")` is false for every `x` — not
 * because the move is impossible, but because it is not this table's to police.
 * The identity guards at the call sites (`stillOurs`) are what keep a
 * superseded runner's `setError` off a newer run.
 *
 * `summary` has no outgoing edges at all: a finished run leaves only by
 * `resetState` (cancel, or the next `/start`) or by `setError`. That is what
 * makes `retryOutlinePage` and `retryOutlineCategorization` re-runs *inside* a
 * terminal run rather than transitions out of one.
 */
export const ALLOWED: Record<OutlinePhase, readonly OutlinePhase[]> = {
  idle: ["surveying"],
  surveying: ["outlining", "summary"],
  outlining: ["review", "summary"],
  review: ["outlining", "batching", "idle"],
  batching: ["categorizing", "summary"],
  categorizing: ["summary"],
  summary: [],
  error: ["outlining"],
};

/**
 * Whether moving `from → to` is a legal phase transition. Always false for
 * `to === "error"`: failure is the out-of-band edge `setError` applies from any
 * phase without consulting this table (see {@link ALLOWED}).
 */
export function canTransition(from: OutlinePhase, to: OutlinePhase): boolean {
  return ALLOWED[from].includes(to);
}

/**
 * Terminal phases are the ones a run can rest in with no work in flight: the
 * `idle` start state, the post-batch `summary`, and the `error` rest state.
 * `/start` only accepts a new run from a terminal phase.
 */
export function isTerminal(phase: OutlinePhase): boolean {
  return phase === "idle" || phase === "summary" || phase === "error";
}

/**
 * Phases in which an Agent is working: neither terminal nor `review`, where
 * the run waits on a human. A client follows a run by polling only in these;
 * in `review` the state moves only when someone acts on it, and an action
 * answers with the state it produced.
 */
export function isWorkingPhase(phase: OutlinePhase): boolean {
  return !isTerminal(phase) && phase !== "review";
}

/**
 * Phases in which no approved Page has been written to disk yet. `review` is
 * the boundary: approval is what moves a run to `batching`, and `batching` is
 * the first phase that publishes Pages (ADR-0011, ADR-0038 "a Page is written
 * only after its complete output passes validation").
 *
 * Re-propose from `error` is only sound for a run that failed in one of these
 * phases. Re-proposing a run that failed in `batching` or `categorizing` would
 * send it back to `outlining` with its published Pages still on disk, and a
 * second approval would regenerate them.
 */
export function isPrePublicationPhase(phase: OutlinePhase): boolean {
  return (
    phase === "idle" ||
    phase === "surveying" ||
    phase === "outlining" ||
    phase === "review"
  );
}
