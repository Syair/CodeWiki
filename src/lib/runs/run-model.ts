/**
 * The process-owned run's wire model: what a run snapshot is, and the one
 * phase predicate every surface reads it with.
 *
 * Kept apart from `run-store` because both sides of the wire need it and only the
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
type RunCore = {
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

/**
 * What a run endpoint's read and cancel answer: the project's latest run, or
 * null when it has none (never started, or evicted). Its start answers the
 * snapshot itself.
 */
export type RunRead<TSnapshot> = { run: TSnapshot | null };

/** The one phase predicate for every process-owned run, on either side of the wire. */
export function isRunInFlight(phase: RunPhase): boolean {
  return phase === "running" || phase === "cancelling";
}

export function isRunTerminal(phase: RunPhase): boolean {
  return !isRunInFlight(phase);
}

/**
 * How often a process-owned run's runner stamps `heartbeatAt`: the run store
 * and Planning's outline state both tick at it. The liveness thresholds below
 * are counted in missed beats, so they move with it.
 */
export const RUN_HEARTBEAT_MS = 5_000;
/** Six missed beats: the runner may be stalled. */
const HEARTBEAT_STALE_MS = 6 * RUN_HEARTBEAT_MS;
/** Two beats with no output: still running, just quiet. */
const QUIET_ACTIVITY_MS = 2 * RUN_HEARTBEAT_MS;

type RunLiveness = {
  kind: "active" | "quiet" | "stalled";
  label: string;
  message: string;
};

/**
 * How alive an in-flight run looks from its last heartbeat and last output,
 * in the one wording every progress card shows. `heartbeatAgeMs` is null
 * before the runner's first beat.
 */
export function describeRunLiveness({
  activityAgeMs,
  heartbeatAgeMs,
}: {
  activityAgeMs: number;
  heartbeatAgeMs: number | null;
}): RunLiveness {
  if (heartbeatAgeMs === null) {
    return {
      kind: "quiet",
      label: "Waiting for heartbeat",
      message: "Waiting for the agent to report its first heartbeat.",
    };
  }
  if (heartbeatAgeMs >= HEARTBEAT_STALE_MS) {
    return {
      kind: "stalled",
      label: "Heartbeat stale",
      message: "No recent heartbeat — the agent may be stalled.",
    };
  }
  if (activityAgeMs >= QUIET_ACTIVITY_MS) {
    return {
      kind: "quiet",
      label: "Agent running",
      message: "The agent is still running; waiting for output.",
    };
  }
  return {
    kind: "active",
    label: "Agent active",
    message: "The agent is active and reporting progress.",
  };
}
