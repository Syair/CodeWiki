/**
 * The process-owned run's wire model: what a run snapshot is, and the one
 * phase predicate every surface reads it with.
 *
 * Split from `run-store` because both sides of the wire need it and only the
 * server may have the store: the store pulls in `run-ownership` (process-global
 * state, AbortControllers) and an Agent, none of which belongs in a browser
 * bundle. This module has no imports, so a component can value-import the
 * predicate without dragging any of that along.
 */

/**
 * The coding Agent + model driving a run, as it is recorded *on* the run.
 *
 * Deliberately not `Agent`: what a snapshot keeps is the identity the run was
 * launched with, frozen, so changing the global selection cannot rewrite run
 * history. Planning's `OutlineState.runAgent` carries the same three fields for
 * the same reason, so the shape is declared once here.
 */
export type RunAgentRef = {
  id: string;
  model: string | null;
  effort: string | null;
};

export type RunPhase =
  | "running"
  | "cancelling"
  | "complete"
  | "cancelled"
  | "error";

/** Lifecycle fields every run snapshot carries, whatever the operation. */
export type RunCore = {
  id: string;
  projectPath: string;
  phase: RunPhase;
  agent: RunAgentRef;
  startedAt: string;
  updatedAt: string;
  lastActivityAt: string;
  heartbeatAt: string;
  error?: string;
};

/**
 * The public snapshot: lifecycle plus the operation's own fields, flattened
 * rather than nested under a `detail` key. Nesting would have been tidier here
 * and worse everywhere else — `snapshot.pages` and `snapshot.progress` are
 * what clients, tests, and the wire format already say.
 */
export type RunSnapshot<TDetail> = RunCore & TDetail;

/** The one phase predicate for every process-owned run, on either side of the wire. */
export function isRunInFlight(phase: RunPhase): boolean {
  return phase === "running" || phase === "cancelling";
}

export function isRunTerminal(phase: RunPhase): boolean {
  return !isRunInFlight(phase);
}
