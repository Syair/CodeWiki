/**
 * The one cancellation vocabulary at the Agent boundary.
 *
 * A cancelled invocation reaches a pipeline two ways: as a *result* (the CLI
 * child we SIGTERMed exits 143, and every other adapter and decorator reports
 * a cancel with the same code so callers need one test) or as a *thrown*
 * {@link AgentCancelledError} (a call aborted before it started, e.g. while
 * queued for capacity). {@link isCancellation} recognises both, so no caller
 * compares an exit code or an error message by hand.
 */

import type { AgentResult, AgentTerminalReason } from "./agent";

/** Exit code every transport reports for our own cancel (128 + SIGTERM). */
export const CANCELLED_EXIT_CODE = 143;

/** The user-facing word for a cancelled run. Display text, never a test. */
export const CANCELLED_MESSAGE = "Cancelled";

/** Thrown when an Agent call is cancelled before it produced a result. */
export class AgentCancelledError extends Error {
  readonly cancelled = true;
  constructor() {
    super(CANCELLED_MESSAGE);
    this.name = "AgentCancelledError";
  }
}

/**
 * True when `value` — an invocation result or a thrown error — is a
 * cancellation, or when `signal` has already aborted: a run the user stopped
 * reads as cancelled whatever its last call happened to return.
 */
export function isCancellation(value: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (value instanceof AgentCancelledError) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    value.code === CANCELLED_EXIT_CODE
  );
}

/** The result a decorator returns for a call it cancelled itself. */
export function cancelledResult(stderr = ""): AgentResult {
  return { stdout: "", stderr, code: CANCELLED_EXIT_CODE };
}

/**
 * An exit code's terminal reason, for an invocation whose adapter reported
 * none of its own (a CLI, a legacy or fake result).
 */
export function terminalReasonOfExit(code: number | null): AgentTerminalReason {
  if (code === 0) return "completed";
  return code === CANCELLED_EXIT_CODE ? "cancelled" : "error";
}
