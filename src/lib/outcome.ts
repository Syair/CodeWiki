/**
 * The one outcome vocabulary an operation's refusal is classified into, so
 * each transport maps it once (`app/api/http-errors.ts` to an HTTP status,
 * the Live endpoint's `guard` to `isError`, the CLI to an exit code) instead
 * of every route, tool and command keeping its own table of what a refusal
 * means. The words of a refusal are the operation's, authored for whoever
 * asked; only how loudly a transport reports it differs.
 *
 * A leaf: no wiki, agent or transport imports, so every layer may use it.
 */

import { ZodError } from "zod";

/**
 * - `bad-request`: the caller sent something malformed, or named a choice
 *   that does not exist for what it named (a model the Agent lacks);
 * - `not-found`: the thing the caller named does not exist;
 * - `conflict`: the request is well formed but the state it acts on refuses
 *   it (the Page moved, no Agent is configured, a pass was refused);
 * - `forbidden`: the caller's authority may not do this (ADR-0059);
 * - `busy`: another write holds the lock; the same request may succeed later.
 */
export const FAILURE_OUTCOMES = [
  "bad-request",
  "not-found",
  "conflict",
  "forbidden",
  "busy",
] as const;

export type FailureOutcome = (typeof FAILURE_OUTCOMES)[number];

/** An operation result's class: it did what was asked, or one of the refusals. */
export type Outcome = "ok" | FailureOutcome;

/**
 * A refusal an operation throws, with its class and a message authored for
 * the caller. Every domain error a transport should report as the caller's
 * (not as an internal fault) is one of these, so classifying a thrown value
 * needs no list of error types that a new one could be missing from.
 */
export class OperationError extends Error {
  constructor(
    readonly outcome: FailureOutcome,
    message: string,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

export type ClassifiedError = { outcome: FailureOutcome; message: string; issues?: string[] };

/** One schema issue as every surface prints it: `path.to.field: message`. */
export function zodIssueLines(err: ZodError): string[] {
  return err.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`);
}

/**
 * A thrown value as the caller's refusal, or null for anything else: an
 * unclassified throw is a bug, and its message (paths, environment detail)
 * stays with whoever runs the process rather than reaching the caller.
 */
export function classifyError(err: unknown): ClassifiedError | null {
  if (err instanceof OperationError) return { outcome: err.outcome, message: err.message };
  if (err instanceof ZodError) {
    return { outcome: "bad-request", message: "Invalid request", issues: zodIssueLines(err) };
  }
  return null;
}
