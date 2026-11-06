"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSelection } from "@/lib/agents/preferences";
import type { ActionResult } from "@/lib/http/action-result";
import { isWorkingPhase } from "@/lib/wiki/planning/outline-phase";
import {
  approvePlan,
  cancelPlanning,
  decidePlan,
  editPlan,
  publishOutlineState,
  refreshOutlineState,
  reproposePlan,
  retryPlannedPage,
  retryPlanningCategorization,
  startPlanning,
  subscribeOutlineState,
  type PlanningDecisionAction,
  type PlanningEditAction,
} from "@/lib/wiki/planning/planning-client";
import type { PlanningBatchPreset } from "@/lib/wiki/planning/planning-contract";
import type { OutlineStateSnapshot, PlanningIntent } from "./types";

/**
 * The client half of Planning (COD-198).
 *
 * The server side is one deep Module behind a handful of review-gated routes.
 * The client side was not: PlanShell held nine hand-written `fetch` calls, an
 * ETag ref, a self-scheduling poll, and — because each call site had made its
 * own choice — three different answers to "what happens when this fails". A
 * start refetched, an approve did not, and a Coverage start had its own catch
 * with its own message. Which recovery you got depended on which button you
 * pressed.
 *
 * One policy now, stated here:
 *
 *   - **one request path per verb.** Default, Coverage, Area, and Discovery
 *     starts differ only by their tagged {@link PlanningIntent}, so they are
 *     one call, not four. Review edits and remembered decisions go through
 *     the same path as every other mutation.
 *   - **a successful mutation is a state read.** Every Planning route answers
 *     with the current snapshot, so applying it is the update — a follow-up GET
 *     would only be a slower way to learn the same thing.
 *   - **a failure reattaches.** Refusals are usually *about* server state the
 *     view is out of date on — a 409 is "a run you don't know about is already
 *     in flight" — so every failed mutation re-reads. Stranding the user on a
 *     start screen while a run they cannot see or cancel is working is the
 *     failure mode this prevents.
 *   - **polling never overlaps, and stops while no Agent works.** The state
 *     comes from the one shared feed (`planning-client`), which keeps one
 *     request in flight at a time. This session asks for a read every second
 *     only in a working phase (`isWorkingPhase`): never in a resting phase,
 *     and never in `review`, where the wait is human and can be long, and
 *     where the person's own edits answer with the new state. (The Sidebar,
 *     resident on every route, keeps its own slower cadence on the same feed,
 *     so a change made from another tab still arrives.)
 *
 * PlanShell composes agent selection and phase views on top and knows nothing
 * about route payloads or transport sequencing.
 */

const POLL_INTERVAL_MS = 1000;

type PlanningSession = {
  /** The authoritative server snapshot, or null before the first read. */
  state: OutlineStateSnapshot | null;
  /** The last action failure, for the shell's banner. */
  error: string | null;
  setError: (message: string | null) => void;
  /** A first/read retryable failure, shown while no authoritative state exists. */
  loadError: string | null;
  /** Read state out of band with the poll. */
  refresh: () => Promise<void>;
  start: (input: {
    intent: PlanningIntent;
    agent: AgentSelection;
    pageBudget?: PlanningBatchPreset;
  }) => Promise<boolean>;
  approve: (input: {
    agent: AgentSelection;
    pageIds: string[];
  }) => Promise<boolean>;
  repropose: (agent: AgentSelection) => Promise<boolean>;
  /** Cancel the run, or reset a finished one — the same op, either way. */
  cancel: () => Promise<boolean>;
  retry: (input: {
    agent: AgentSelection;
    pageId: string;
  }) => Promise<boolean>;
  retryCategorize: (agent: AgentSelection) => Promise<boolean>;
  /** A reviewer's edit to the draft outline. */
  edit: (action: PlanningEditAction) => Promise<boolean>;
  /** Hide or restore a proposal, or clear every remembered decision. */
  decide: (action: PlanningDecisionAction) => Promise<boolean>;
};

/** What a start is called when its network attempt never reached the server. */
function startFailureMessage(intent: PlanningIntent): string {
  switch (intent.kind) {
    case "coverage":
      return "Couldn’t start Coverage planning.";
    case "area":
      return "Couldn’t start Area planning.";
    case "discovery":
      return "Couldn’t start Discovery planning.";
    default:
      return "Couldn’t start planning.";
  }
}

/** A mutation response body is a snapshot when it carries the phase field. */
function isSnapshot(value: unknown): value is OutlineStateSnapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OutlineStateSnapshot).phase === "string"
  );
}

export function usePlanningSession(): PlanningSession {
  const [state, setState] = useState<OutlineStateSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const stateRef = useRef<OutlineStateSnapshot | null>(null);

  // First paint: the phase comes from the server, so nothing can render until
  // the feed's first answer lands.
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeOutlineState({
      representation: "full",
      cadence: (phase) =>
        phase !== null && isWorkingPhase(phase) ? POLL_INTERVAL_MS : null,
      onUpdate: (update) => {
        if (update.representation !== "full") return;
        stateRef.current = update.snapshot;
        setState(update.snapshot);
        setLoadError(null);
      },
      onError: (failure) => {
        // A failed read is not a state change once a snapshot exists. Before
        // the first one, surface a retryable state instead of spinning
        // forever on the loading screen.
        if (stateRef.current) return;
        setLoadError(
          failure.status === undefined
            ? "Unable to load planning state."
            : `Unable to load planning state (HTTP ${failure.status}).`,
        );
      },
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, []);

  const refresh = useCallback(() => refreshOutlineState(), []);

  /**
   * Every Planning mutation, with the one error and snapshot policy. Returns
   * whether the op was accepted, so a caller can sequence UI on it.
   */
  const mutate = useCallback(
    async (
      call: () => Promise<ActionResult<OutlineStateSnapshot>>,
      /** Shown when the request never reached the server. */
      networkError: string,
    ): Promise<boolean> => {
      setError(null);
      const result = await call();
      if (!result.ok) {
        // A request that never reached the server has no server message; the
        // per-verb wording stands in for it. `status` is absent exactly then.
        if (mountedRef.current) {
          setError(result.status === undefined ? networkError : result.error);
        }
        // Refusals are usually about server state this view is behind on —
        // a 409 names an in-flight run it never saw. Re-read so the UI
        // reattaches to the authoritative run (where Cancel lives).
        await refreshOutlineState();
        return false;
      }
      // The response already *is* the current snapshot; a follow-up GET
      // would be a slower way to learn the same thing.
      if (isSnapshot(result.data)) publishOutlineState(result.data);
      else await refreshOutlineState();
      return true;
    },
    [],
  );

  // Each action is memoized on `mutate` alone. Consumers gate effects on these
  // — PlanShell's scoped auto-start among them — and an inline closure per
  // render turns such an effect into a per-render request.
  const start = useCallback<PlanningSession["start"]>(
    (input) => mutate(() => startPlanning(input), startFailureMessage(input.intent)),
    [mutate],
  );

  const approve = useCallback<PlanningSession["approve"]>(
    (input) => mutate(() => approvePlan(input), "Couldn’t approve the plan."),
    [mutate],
  );

  const repropose = useCallback<PlanningSession["repropose"]>(
    (agent) => mutate(() => reproposePlan(agent), "Couldn’t re-propose the plan."),
    [mutate],
  );

  const cancel = useCallback<PlanningSession["cancel"]>(
    () => mutate(cancelPlanning, "Couldn’t cancel the run."),
    [mutate],
  );

  const retry = useCallback<PlanningSession["retry"]>(
    (input) => mutate(() => retryPlannedPage(input), "Couldn’t retry the Page."),
    [mutate],
  );

  const retryCategorize = useCallback<PlanningSession["retryCategorize"]>(
    (agent) =>
      mutate(() => retryPlanningCategorization(agent), "Couldn’t retry categorization."),
    [mutate],
  );

  const edit = useCallback<PlanningSession["edit"]>(
    (action) => mutate(() => editPlan(action), "Couldn’t save the edit."),
    [mutate],
  );

  const decide = useCallback<PlanningSession["decide"]>(
    (action) => mutate(() => decidePlan(action), "Couldn’t save the decision."),
    [mutate],
  );

  return {
    state,
    error,
    setError,
    loadError,
    refresh,
    start,
    approve,
    repropose,
    cancel,
    retry,
    retryCategorize,
    edit,
    decide,
  };
}
