/**
 * The outline pass's phase vocabulary and its legal transitions — the pure,
 * globals-free core of the state machine (COD-48, ADR-0011).
 *
 * `outline-state.ts` holds the live per-project state behind a `globalThis`
 * singleton; this module holds only the *rules*: which phases exist, which
 * `from → to` moves are legal, and which phases are terminal. Keeping it pure
 * makes the transition table unit-testable without touching the store, and
 * gives `transitionPhase` (the store) and the ops (`outline-ops.ts`) one source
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
 * `ALLOWED[from]`. The edges, by origin:
 *
 *   - idle → surveying        start (after `resetState`)
 *   - surveying → outlining    survey pass completes
 *   - outlining → review       outline pass / area bootstrap completes
 *   - review → outlining       re-propose
 *   - review → batching        approve
 *   - review → idle            cancel (discard the draft)
 *   - batching → categorizing  generated roots need Category reconciliation
 *   - batching → summary       batch completes without Category reconciliation
 *   - categorizing → summary   navigation organization completes, or is cancelled
 *   - summary → surveying      start a fresh run
 *   - error → surveying        start a fresh run
 *   - error → outlining        re-propose from a failed outline pass
 *   - *any* → error            failure
 *
 * `error` is reachable from any phase via `setError` (the unconditional escape
 * hatch in the store, which bypasses `transitionPhase`), so the `error` entries
 * here only cover the moves `transitionPhase` itself is asked to make.
 */
export const ALLOWED: Record<OutlinePhase, readonly OutlinePhase[]> = {
  idle: ["surveying"],
  surveying: ["outlining", "summary", "error"],
  outlining: ["review", "summary", "error"],
  review: ["outlining", "batching", "idle", "error"],
  batching: ["categorizing", "summary", "error"],
  categorizing: ["summary", "error"],
  summary: ["surveying", "error"],
  error: ["surveying", "outlining", "error"],
};

/** Whether moving `from → to` is a legal phase transition. */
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
