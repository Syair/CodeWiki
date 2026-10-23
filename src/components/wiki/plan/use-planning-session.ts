"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson, postJson } from "@/lib/http/action-result";
import type { PlanningBatchPreset } from "@/lib/wiki/planning/planning-queue";
import type { OutlineStateSnapshot, PlanningIntent } from "./types";
import { isTerminalPhase } from "./types";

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
 *     one call, not four.
 *   - **a successful mutation is a state read.** Every Planning route answers
 *     with the current snapshot, so applying it is the update — a follow-up GET
 *     would only be a slower way to learn the same thing.
 *   - **a failure reattaches.** Refusals are usually *about* server state the
 *     view is out of date on — a 409 is "a run you don't know about is already
 *     in flight" — so every failed mutation re-reads. Stranding the user on a
 *     start screen while a run they cannot see or cancel is working is the
 *     failure mode this prevents.
 *   - **polling never overlaps.** One request in flight at a time, the next
 *     scheduled only after the last settles, and no poll at all in a resting
 *     phase (`isTerminalPhase`) — including `review`, where the wait is human.
 *
 * PlanShell composes agent selection and phase views on top and knows nothing
 * about route payloads or transport sequencing.
 */

const POLL_INTERVAL_MS = 1000;

/** The Agent fields a Planning mutation carries. */
export type PlanningAgentSelection = {
  agentId: string;
  model?: string;
  effort?: string;
};

export type PlanningSession = {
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
    agent: PlanningAgentSelection;
    pageBudget?: PlanningBatchPreset;
  }) => Promise<boolean>;
  approve: (input: {
    agent: PlanningAgentSelection;
    pageIds: string[];
  }) => Promise<boolean>;
  repropose: (agent: PlanningAgentSelection) => Promise<boolean>;
  /** Cancel the run, or reset a finished one — the same op, either way. */
  cancel: () => Promise<boolean>;
  retry: (input: {
    agent: PlanningAgentSelection;
    pageId: string;
  }) => Promise<boolean>;
  retryCategorize: (agent: PlanningAgentSelection) => Promise<boolean>;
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

function agentBody(agent: PlanningAgentSelection): Record<string, unknown> {
  return {
    agentId: agent.agentId,
    model: agent.model || undefined,
    effort: agent.effort || undefined,
  };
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
  const etagRef = useRef<string | null>(null);
  const readInFlightRef = useRef(false);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(false);
  const stateRef = useRef<OutlineStateSnapshot | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applySnapshot = useCallback((snapshot: OutlineStateSnapshot) => {
    if (!mountedRef.current) return;
    stateRef.current = snapshot;
    setState(snapshot);
    setLoadError(null);
  }, []);

  const refresh = useCallback(async () => {
    // Single-flight: a poll that fires while the previous read is still open
    // would only race it to the same answer.
    if (readInFlightRef.current) return;
    readInFlightRef.current = true;
    try {
      // Conditional, not `readActionResponse`: this read's 304 is a success
      // that carries no body, and the ETag has to come off the response before
      // the body is decoded. It is the one Planning request the shared reader
      // would have to be told to ignore.
      const headers = etagRef.current
        ? { "If-None-Match": etagRef.current }
        : undefined;
      const res = await fetch("/api/outline/state", {
        cache: "no-store",
        ...(headers ? { headers } : {}),
      });
      // 304 is the common case while a run works and nothing has moved.
      if (res.status !== 200) {
        if (mountedRef.current && !stateRef.current) {
          setLoadError(`Unable to load planning state (HTTP ${res.status}).`);
        }
        return;
      }
      if (!mountedRef.current) return;
      const etag = res.headers.get("ETag");
      if (etag && /^"[^"]+"$/.test(etag)) etagRef.current = etag;
      applySnapshot((await res.json()) as OutlineStateSnapshot);
    } catch {
      // A network blip is not a state change once a snapshot exists. Before the
      // first successful read, surface a retryable state instead of spinning
      // forever on the loading screen.
      if (mountedRef.current && !stateRef.current) {
        setLoadError("Unable to load planning state.");
      }
    } finally {
      readInFlightRef.current = false;
    }
  }, [applySnapshot]);

  /**
   * Every Planning mutation, with the one error and snapshot policy. Returns
   * whether the op was accepted, so a caller can sequence UI on it.
   */
  const mutate = useCallback(
    async (input: {
      path: string;
      body?: Record<string, unknown>;
      /** Shown when the request never reached the server. */
      networkError: string;
    }): Promise<boolean> => {
      setError(null);
      const result =
        input.body === undefined
          ? await fetchJson<OutlineStateSnapshot>(input.path, { method: "POST" })
          : await postJson<OutlineStateSnapshot>(input.path, input.body);
      if (!result.ok) {
        // A request that never reached the server has no server message; the
        // per-verb wording stands in for it. `status` is absent exactly then.
        if (mountedRef.current) {
          setError(result.status === undefined ? input.networkError : result.error);
        }
        // Refusals are usually about server state this view is behind on —
        // a 409 names an in-flight run it never saw. Re-read so the UI
        // reattaches to the authoritative run (where Cancel lives).
        await refresh();
        return false;
      }
      // The response already *is* the current snapshot; a follow-up GET
      // would be a slower way to learn the same thing.
      if (isSnapshot(result.data)) applySnapshot(result.data);
      else await refresh();
      return true;
    },
    [applySnapshot, refresh],
  );

  // First paint: the phase comes from the server, so nothing can render until
  // this lands.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const phase = state?.phase;
  useEffect(() => {
    if (!phase) return;
    let cancelled = false;
    const stopPoll = () => {
      if (pollRef.current) {
        clearTimeout(pollRef.current);
        pollRef.current = null;
      }
    };
    // A resting phase has nothing to poll for — `review` included: the wait is
    // human, and it can be long.
    if (isTerminalPhase(phase)) {
      stopPoll();
      return stopPoll;
    }
    const schedule = () => {
      if (cancelled || pollRef.current) return;
      pollRef.current = setTimeout(() => {
        pollRef.current = null;
        void refresh().finally(schedule);
      }, POLL_INTERVAL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      stopPoll();
    };
  }, [phase, refresh]);

  // Each action is memoized on `mutate` alone. Consumers gate effects on these
  // — PlanShell's scoped auto-start among them — and an inline closure per
  // render turns such an effect into a per-render request.
  const start = useCallback<PlanningSession["start"]>(
    ({ intent, agent, pageBudget }) =>
      mutate({
        path: "/api/outline/start",
        body: {
          ...agentBody(agent),
          intent,
          ...(pageBudget === undefined ? {} : { pageBudget }),
        },
        networkError: startFailureMessage(intent),
      }),
    [mutate],
  );

  const approve = useCallback<PlanningSession["approve"]>(
    ({ agent, pageIds }) =>
      mutate({
        path: "/api/outline/approve",
        body: { ...agentBody(agent), pageIds },
        networkError: "Couldn’t approve the plan.",
      }),
    [mutate],
  );

  const repropose = useCallback<PlanningSession["repropose"]>(
    (agent) =>
      mutate({
        path: "/api/outline/re-propose",
        body: agentBody(agent),
        networkError: "Couldn’t re-propose the plan.",
      }),
    [mutate],
  );

  const cancel = useCallback<PlanningSession["cancel"]>(
    () =>
      mutate({
        path: "/api/outline/cancel",
        networkError: "Couldn’t cancel the run.",
      }),
    [mutate],
  );

  const retry = useCallback<PlanningSession["retry"]>(
    ({ agent, pageId }) =>
      mutate({
        path: "/api/outline/retry",
        body: { ...agentBody(agent), pageId },
        networkError: "Couldn’t retry the Page.",
      }),
    [mutate],
  );

  const retryCategorize = useCallback<PlanningSession["retryCategorize"]>(
    (agent) =>
      mutate({
        path: "/api/outline/categorize",
        body: agentBody(agent),
        networkError: "Couldn’t retry categorization.",
      }),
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
  };
}
