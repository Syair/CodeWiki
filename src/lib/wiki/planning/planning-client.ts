/**
 * Browser transport for Planning (ADR-0011, COD-198): the review-gated
 * `/api/outline/*` mutations, each answering with the current snapshot, and
 * the one conditional poll of `/api/outline/state` every Planning watcher in
 * the browser shares.
 *
 * Two surfaces watch the state: the Sidebar (resident on every route, for its
 * "Resume planning →" affordance) and the Planning session on `/wiki/plan`.
 * One feed polls at the fastest cadence any subscriber asks for, reads the full
 * snapshot only while a subscriber needs it (the phase-only representation
 * otherwise), and hands every answer to every subscriber. The mutations below
 * publish their successful snapshots into that feed before answering, so the
 * Sidebar learns the new phase whichever caller initiated the operation.
 * Callers retain presentation errors and the ordering of failure recovery.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import {
  fetchJson,
  getJson,
  getJsonIfChanged,
  postJson,
  type ActionFailure,
  type ActionResult,
} from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { CoveragePlanResult } from "./coverage-result";
import type { OutlinePhase } from "./outline-phase";
import type { OutlineStateSnapshot } from "./outline-state";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";
import type { PlanningBatchPreset } from "./planning-contract";
import type { EditAction, PlanningDecisionAction } from "./planning-ops";

/* ------------------------------------------------------------------------ */
/* Mutations — every one answers with the snapshot it produced.               */
/* ------------------------------------------------------------------------ */

type PlanningAnswer = Promise<ActionResult<OutlineStateSnapshot>>;

/** A mutation response body is a snapshot when it carries the phase field. */
function isSnapshot(value: unknown): value is OutlineStateSnapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OutlineStateSnapshot).phase === "string"
  );
}

/** Successful mutations update every subscriber before answering their caller. */
async function reconcileMutation(answer: PlanningAnswer): PlanningAnswer {
  const result = await answer;
  if (result.ok) {
    if (isSnapshot(result.data)) publishOutlineState(result.data);
    else await refreshOutlineState();
  }
  return result;
}

export function startPlanning(input: {
  intent: PlanningIntent;
  agent: AgentSelection;
  pageBudget?: PlanningBatchPreset;
}): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/start", {
    ...agentSelectionBody(input.agent),
    intent: input.intent,
    ...(input.pageBudget === undefined ? {} : { pageBudget: input.pageBudget }),
  }));
}

export function approvePlan(input: {
  agent: AgentSelection;
  pageIds: string[];
}): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/approve", {
    ...agentSelectionBody(input.agent),
    pageIds: input.pageIds,
  }));
}

export function reproposePlan(agent: AgentSelection): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/re-propose", agentSelectionBody(agent)));
}

/** Cancel the run, or reset a finished one — the same op, either way. */
export function cancelPlanning(): PlanningAnswer {
  return reconcileMutation(fetchJson("/api/outline/cancel", { method: "POST" }));
}

export function retryPlannedPage(input: {
  agent: AgentSelection;
  pageId: string;
}): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/retry", {
    ...agentSelectionBody(input.agent),
    pageId: input.pageId,
  }));
}

export function retryPlanningCategorization(agent: AgentSelection): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/categorize", agentSelectionBody(agent)));
}

/** A reviewer's edit to the draft outline (valid in `review`). */
export type PlanningEditAction = EditAction;

export function editPlan(action: PlanningEditAction): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/edit", action));
}

/** A remembered Planning decision: hide a proposal, restore one, or clear them all. */
export type { PlanningDecisionAction };

export function decidePlan(action: PlanningDecisionAction): PlanningAnswer {
  return reconcileMutation(postJson("/api/outline/decision", action));
}

/** The Coverage a finished scoped run moved, measured live. */
export function readCoveragePlanResult(): Promise<ActionResult<CoveragePlanResult>> {
  return getJson<CoveragePlanResult>("/api/outline/coverage-result");
}

/* ------------------------------------------------------------------------ */
/* The shared state feed.                                                    */
/* ------------------------------------------------------------------------ */

/** What one read of the feed carries: a full snapshot, or only its phase. */
type OutlineStateUpdate =
  | { representation: "full"; snapshot: OutlineStateSnapshot }
  | { representation: "phase"; phase: OutlinePhase };

type OutlineStateSubscriber = {
  /** Whether this subscriber needs the full snapshot, or the phase alone. */
  representation: "full" | "phase";
  /**
   * Milliseconds until this subscriber next wants a read, given the latest
   * phase the feed knows (null before the first answer), or null for none.
   * Asked again after every read and on every `reschedule`.
   */
  cadence(phase: OutlinePhase | null): number | null;
  onUpdate(update: OutlineStateUpdate): void;
  /** A read that failed. A 304 is not a failure; it is no update at all. */
  onError?(failure: ActionFailure): void;
};

const STATE = "/api/outline/state";

type Feed = {
  subscribers: Set<OutlineStateSubscriber>;
  /** The latest answer per representation, with its validator. */
  latest: {
    full: { etag: string | null; snapshot: OutlineStateSnapshot } | null;
    phase: { etag: string | null; phase: OutlinePhase } | null;
  };
  inFlight: Promise<void> | null;
  /** Whether the open read asked for the full snapshot. */
  inFlightFull: boolean;
  /**
   * A subscriber needing the full snapshot joined while a phase-only read was
   * open; read again, in full, once it settles.
   */
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

const feed: Feed = {
  subscribers: new Set(),
  latest: { full: null, phase: null },
  inFlight: null,
  inFlightFull: false,
  again: false,
  timer: null,
};

function latestPhase(): OutlinePhase | null {
  return feed.latest.full?.snapshot.phase ?? feed.latest.phase?.phase ?? null;
}

function needsFull(): boolean {
  for (const s of feed.subscribers) if (s.representation === "full") return true;
  return false;
}

function dispatch(update: OutlineStateUpdate): void {
  for (const s of [...feed.subscribers]) s.onUpdate(update);
}

function schedule(): void {
  if (feed.timer) clearTimeout(feed.timer);
  feed.timer = null;
  const phase = latestPhase();
  let delay: number | null = null;
  for (const s of feed.subscribers) {
    const wanted = s.cadence(phase);
    if (wanted !== null && (delay === null || wanted < delay)) delay = wanted;
  }
  if (delay === null) return;
  feed.timer = setTimeout(() => {
    feed.timer = null;
    void refreshOutlineState();
  }, delay);
}

async function readOnce(): Promise<void> {
  const full = needsFull();
  feed.inFlightFull = full;
  const result = full
    ? await getJsonIfChanged<OutlineStateSnapshot>(STATE, feed.latest.full?.etag ?? null)
    : await getJsonIfChanged<{ phase: OutlinePhase }>(
        `${STATE}?fields=phase`,
        feed.latest.phase?.etag ?? null,
      );
  if (!result.ok) {
    for (const s of [...feed.subscribers]) s.onError?.(result);
    return;
  }
  // 304 is the common case while a run works and nothing has moved.
  if (!result.data.changed) return;
  if (full) {
    const snapshot = result.data.data as OutlineStateSnapshot;
    feed.latest.full = { etag: result.data.etag, snapshot };
    dispatch({ representation: "full", snapshot });
  } else {
    const { phase } = result.data.data as { phase: OutlinePhase };
    feed.latest.phase = { etag: result.data.etag, phase };
    dispatch({ representation: "phase", phase });
  }
}

/**
 * Read the state now, out of band with the cadence. Single-flight: a read
 * asked for while one is open joins it rather than racing it to the same
 * answer — unless the open read is phase-only and a subscriber now needs the
 * full snapshot, in which case one full read follows it.
 */
export function refreshOutlineState(): Promise<void> {
  if (feed.inFlight) {
    if (needsFull() && !feed.inFlightFull) feed.again = true;
    return feed.inFlight;
  }
  const run = (async () => {
    do {
      feed.again = false;
      await readOnce();
    } while (feed.again && feed.subscribers.size > 0);
  })().finally(() => {
    feed.inFlight = null;
    schedule();
  });
  feed.inFlight = run;
  return run;
}

/**
 * Join the feed. The subscriber is handed the latest answer it can use at
 * once, and a read starts so it does not wait a whole cadence for a current
 * one. Returns the unsubscribe; the last one out stops the timer.
 */
export function subscribeOutlineState(subscriber: OutlineStateSubscriber): () => void {
  feed.subscribers.add(subscriber);
  const full = feed.latest.full;
  if (full) subscriber.onUpdate({ representation: "full", snapshot: full.snapshot });
  else if (subscriber.representation === "phase" && feed.latest.phase) {
    subscriber.onUpdate({ representation: "phase", phase: feed.latest.phase.phase });
  }
  void refreshOutlineState();
  return () => {
    feed.subscribers.delete(subscriber);
    schedule();
  };
}

/** Re-ask every subscriber's cadence, after something it depends on changed. */
export function rescheduleOutlineState(): void {
  schedule();
}

/**
 * Hand the feed a snapshot a mutation answered with. Every subscriber sees
 * it, and the full validator is dropped: the next full read is unconditional,
 * so a 304 can never vouch for a state older than this one.
 */
function publishOutlineState(snapshot: OutlineStateSnapshot): void {
  feed.latest.full = { etag: null, snapshot };
  dispatch({ representation: "full", snapshot });
  schedule();
}

/** Test-only: forget every answer, subscriber and timer. */
export function resetOutlineStateFeed(): void {
  if (feed.timer) clearTimeout(feed.timer);
  feed.subscribers.clear();
  feed.latest = { full: null, phase: null };
  feed.inFlight = null;
  feed.inFlightFull = false;
  feed.again = false;
  feed.timer = null;
}
