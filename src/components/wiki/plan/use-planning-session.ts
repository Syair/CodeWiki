"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSelection } from "@/lib/agents/preferences";
import { describeFailure, type ActionResult } from "@/lib/http/action-result";
import { isWorkingPhase } from "@/lib/wiki/planning/outline-phase";
import {
  approvePlan,
  cancelPlanning,
  decidePlan,
  editPlan,
  planFeature,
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
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";

/**
 * The client half of Planning (COD-198).
 *
 * The server side is one deep Module behind a handful of review-gated routes;
 * this hook is the client side, with one answer to "what happens when this
 * fails" whichever button was pressed:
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
  /** Keep an incoming review separate until the person has seen the differences. */
  updatedReview: OutlineStateSnapshot | null;
  acceptReview: () => void;
  reviewEpoch: number;
  /** The last action failure, for the shell's banner. */
  error: string | null;
  setError: (message: string | null) => void;
  /** A first/read retryable failure, shown while no authoritative state exists. */
  loadError: string | null;
  /** Read state out of band with the poll. */
  refresh: () => Promise<void>;
  feature: (input: Parameters<typeof planFeature>[0]) => Promise<boolean>;
  start: (input: {
    initialFeature?: { featureId: string; token: string };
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

/** What a start is called when its failure names the request. */
function startRequestName(intent: PlanningIntent): string {
  switch (intent.kind) {
    case "coverage":
      return "Starting Coverage planning";
    case "area":
      return "Starting Area planning";
    case "discovery":
      return "Starting Discovery planning";
    default:
      return "Starting planning";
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
  const [updatedReview, setUpdatedReview] = useState<OutlineStateSnapshot | null>(null);
  const [reviewEpoch, setReviewEpoch] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const stateRef = useRef<OutlineStateSnapshot | null>(null);
  const acceptReview = () => {
    if (!updatedReview) return;
    stateRef.current = updatedReview;
    setState(updatedReview);
    setReviewEpoch(epoch => epoch + 1);
    setUpdatedReview(null);
    setError(null);
  };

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
        if (stateRef.current?.phase === "review" && update.snapshot.phase === "review" &&
            stateRef.current.reviewRevision !== update.snapshot.reviewRevision) {
          setUpdatedReview(update.snapshot);
          return;
        }
        setUpdatedReview(null);
        stateRef.current = update.snapshot;
        setState(update.snapshot);
        setLoadError(null);
      },
      onError: (failure) => {
        // A failed read is not a state change once a snapshot exists. Before
        // the first one, surface a retryable state instead of spinning
        // forever on the loading screen.
        if (stateRef.current) return;
        setLoadError(describeFailure(failure, "Loading the planning state"));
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
      /** Names the request when the server sent no message of its own. */
      what: string,
    ): Promise<boolean> => {
      setError(null);
      const result = await call();
      if (!result.ok) {
        if (mountedRef.current) setError(describeFailure(result, what));
        // Refusals are usually about server state this view is behind on —
        // a 409 names an in-flight run it never saw. Re-read so the UI
        // reattaches to the authoritative run (where Cancel lives).
        await refreshOutlineState(true);
        return false;
      }
      // The response already *is* the current snapshot; a follow-up GET
      // would be a slower way to learn the same thing.
      if (isSnapshot(result.data)) {
        // The reviewer initiated this change, so it can update the current
        // view and carry the local selection forward.
        stateRef.current = result.data;
        publishOutlineState(result.data);
      }
      else await refreshOutlineState();
      return true;
    },
    [],
  );

  // Capture the rendered revision, never a newer one from a pending read.
  const revision = state?.reviewRevision;
  const start = useCallback<PlanningSession["start"]>(
    (input) => mutate(() => startPlanning(input), startRequestName(input.intent)),
    [mutate],
  );

  const approve = useCallback<PlanningSession["approve"]>(
    (input) => revision && !updatedReview
      ? mutate(() => approvePlan({ ...input, reviewRevision: revision }), "Approving the plan")
      : Promise.resolve(false),
    [mutate, revision, updatedReview],
  );

  const feature = useCallback<PlanningSession["feature"]>(
    input => mutate(() => planFeature(input), "Preparing a Page for this Feature"),
    [mutate],
  );

  const repropose = useCallback<PlanningSession["repropose"]>(
    (agent) => mutate(() => reproposePlan(agent), "Re-proposing the plan"),
    [mutate],
  );

  const cancel = useCallback<PlanningSession["cancel"]>(
    () => mutate(cancelPlanning, "Cancelling the run"),
    [mutate],
  );

  const retry = useCallback<PlanningSession["retry"]>(
    (input) => mutate(() => retryPlannedPage(input), "Retrying the Page"),
    [mutate],
  );

  const retryCategorize = useCallback<PlanningSession["retryCategorize"]>(
    (agent) =>
      mutate(() => retryPlanningCategorization(agent), "Retrying categorization"),
    [mutate],
  );

  const edit = useCallback<PlanningSession["edit"]>(
    (action) => revision && !updatedReview
      ? mutate(() => editPlan(action, revision), "Saving the edit")
      : Promise.resolve(false),
    [mutate, revision, updatedReview],
  );

  const decide = useCallback<PlanningSession["decide"]>(
    (action) => mutate(() => decidePlan(action), "Saving the decision"),
    [mutate],
  );

  return {
    state,
    updatedReview,
    acceptReview,
    reviewEpoch,
    error,
    setError,
    loadError,
    refresh,
    feature,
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
