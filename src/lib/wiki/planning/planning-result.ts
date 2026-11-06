/**
 * The one result-and-error vocabulary every Planning operation answers in.
 *
 * It lives in its own module because both Planning op modules answer in it —
 * `planning-ops` and the decision ops beside their store
 * (`planning-decision-ops`) — and `planning-ops` re-exports the decision ops,
 * so putting the vocabulary in either one would close an import cycle at
 * runtime. A third module keeps the graph acyclic: result <- decisions <- ops.
 *
 * Before ADR-0034's consolidation these types existed twice, once per module,
 * under two names for the same union (`OpErrorCode` / `PlanningErrorCode`). The
 * duplication is what let one side return a raw state object the other side had
 * already learned to redact, so the vocabulary being single-homed is a
 * correctness property, not tidiness.
 */

import { agentResolutionOutcome, type ResolveAgentResult } from "@/lib/agents/resolve";
import { publicSnapshot, type OutlineStateSnapshot } from "./outline-state";

export type PlanningErrorCode = "bad-request" | "not-found" | "conflict" | "internal";
export type PlanningError = { code: PlanningErrorCode; message: string };

export type PlanningResult =
  | { ok: true; snapshot: OutlineStateSnapshot }
  | { ok: false; error: PlanningError };

/**
 * A success answer. Always built from {@link publicSnapshot}, never from raw
 * state: `OutlineStateSnapshot` is an `Omit`, and a wider object is assignable
 * to an `Omit` type, so the compiler cannot catch a leak here (that is exactly
 * how `preparedRun` and later `runId` reached the browser).
 */
export const ok = (cwd: string): PlanningResult => ({
  ok: true,
  snapshot: publicSnapshot(cwd),
});

export const fail = (code: PlanningErrorCode, message: string): PlanningResult => ({
  ok: false,
  error: { code, message },
});

/** The agent resolver's refusal, in the class every surface reports it by. */
export function agentError(
  result: Extract<ResolveAgentResult, { ok: false }>,
): PlanningResult {
  return fail(agentResolutionOutcome(result.reason), result.message);
}
