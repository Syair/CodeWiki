"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  INITIAL_GEN_PROGRESS,
  resolveGenerationRequest,
  type GenOutcome,
  type GenProgress,
  type GenRequest,
} from "@/lib/wiki/gen-events";
import {
  cancelGenRunRequest,
  isGenRunTransportError,
  readGenRun,
  startGenRunRequest,
} from "@/lib/wiki/gen-run-client";
import {
  genOutcomeFromSnapshot,
  isGenRunInFlight,
  type GenRunSnapshot,
} from "@/lib/wiki/gen-run-snapshot";

/** Matches the Drift dashboard's cadence for the same kind of run snapshot. */
const POLL_MS = 1_000;

/**
 * Consecutive failed polls tolerated before the run is reported as lost. One
 * dropped request during a multi-minute agent run must not tear the UI down;
 * a dev-server restart must not leave a modal spinning forever.
 */
const MAX_POLL_FAILURES = 5;

/**
 * One generation run as React state, backed by the process-owned store
 * (COD-195). `run` starts a run through /api/generate/run and polls its
 * snapshot; `progress` is what a modal renders, unchanged from the streaming
 * implementation because the server folds events with the same reducer.
 *
 * The run outlives this hook. Unmounting stops the polling, not the agent —
 * navigate away and back and `attach` picks the run back up mid-flight, which
 * is the whole point of the store.
 */
export function useGeneration(options?: {
  /**
   * Whether to adopt the project's existing run on mount. Defaults to
   * in-flight runs only: a surface that reopens after a run finished should
   * start clean rather than replay a stale result. A surface bound to one Page
   * (the regenerate modal) should also compare `target.overwriteSlug`, so it
   * does not adopt a run started elsewhere.
   */
  attach?: (snapshot: GenRunSnapshot) => boolean;
}): {
  progress: GenProgress;
  running: boolean;
  /** The process-owned snapshot behind `progress`, or null when idle. */
  snapshot: GenRunSnapshot | null;
  run: (request: GenRequest) => Promise<GenOutcome>;
  cancel: () => void;
  reset: () => void;
} {
  const [snapshot, setSnapshot] = useState<GenRunSnapshot | null>(null);
  /** Progress with no snapshot behind it: a start that never got one. */
  const [fallback, setFallback] = useState<GenProgress>(INITIAL_GEN_PROGRESS);

  const attachRef = useRef(options?.attach);
  // Declared before the mount effect below so the first commit syncs the
  // predicate before the reattach read consults it.
  useEffect(() => {
    attachRef.current = options?.attach;
  });
  const failuresRef = useRef(0);
  /** Resolves the promise `run` handed out, once the run reaches terminal. */
  const settleRef = useRef<((outcome: GenOutcome) => void) | null>(null);

  const inFlight = snapshot ? isGenRunInFlight(snapshot.phase) : false;

  const settle = useCallback((outcome: GenOutcome) => {
    const resolve = settleRef.current;
    settleRef.current = null;
    resolve?.(outcome);
  }, []);

  // Adopt an existing run on mount. This is the reattach path: the modal was
  // closed, or the tab navigated away, while the agent kept working.
  useEffect(() => {
    let active = true;
    void readGenRun().then((result) => {
      if (!active || isGenRunTransportError(result) || !result.run) return;
      const adopt = attachRef.current ?? ((s: GenRunSnapshot) => isGenRunInFlight(s.phase));
      if (adopt(result.run)) setSnapshot(result.run);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!inFlight) return;
    failuresRef.current = 0;
    let active = true;
    const interval = setInterval(() => {
      void readGenRun().then((result) => {
        if (!active) return;
        if (isGenRunTransportError(result)) {
          failuresRef.current += 1;
          if (failuresRef.current < MAX_POLL_FAILURES) return;
          setSnapshot(null);
          setFallback((p) => ({ ...p, phase: "error", errorMessage: result.message }));
          settle({ ok: false, cancelled: false, message: result.message });
          return;
        }
        failuresRef.current = 0;
        if (!result.run) {
          // Retention evicted the run before this client read its terminal
          // snapshot. Say so rather than reporting a result we never saw.
          const message = "The generation run is no longer available";
          setSnapshot(null);
          setFallback((p) => ({ ...p, phase: "error", errorMessage: message }));
          settle({ ok: false, cancelled: false, message });
          return;
        }
        setSnapshot(result.run);
        const outcome = genOutcomeFromSnapshot(result.run);
        if (outcome) settle(outcome);
      });
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [inFlight, snapshot?.id, settle]);

  // Unmounting detaches; the run keeps going server-side. Resolve whatever
  // `run` handed out so its awaiting closure is not retained forever.
  useEffect(
    () => () => {
      settle({
        ok: false,
        cancelled: false,
        message: "Detached — the run continues in the background",
      });
    },
    [settle],
  );

  const run = useCallback(
    async (request: GenRequest): Promise<GenOutcome> => {
      const started = await startGenRunRequest(resolveGenerationRequest(request));
      if (isGenRunTransportError(started)) {
        setSnapshot(null);
        setFallback({
          ...INITIAL_GEN_PROGRESS,
          phase: "error",
          errorMessage: started.message,
        });
        return { ok: false, cancelled: false, message: started.message };
      }
      setFallback(INITIAL_GEN_PROGRESS);
      setSnapshot(started);
      const terminal = genOutcomeFromSnapshot(started);
      if (terminal) return terminal;
      return new Promise<GenOutcome>((resolve) => {
        // A previous caller still waiting means two starts overlapped; the
        // store refuses that, so this only fires if a caller ignored a 409.
        settleRef.current?.({
          ok: false,
          cancelled: false,
          message: "Superseded by a newer run",
        });
        settleRef.current = resolve;
      });
    },
    [],
  );

  const cancel = useCallback(() => {
    void cancelGenRunRequest().then((result) => {
      if (isGenRunTransportError(result)) return;
      if (result.run) setSnapshot(result.run);
    });
  }, []);

  // Detaches this hook from the run; it does not stop it. Closing a modal on a
  // working agent is the case the store exists for — `cancel` is the button
  // that means "stop".
  const reset = useCallback(() => {
    settle({
      ok: false,
      cancelled: false,
      message: "Detached — the run continues in the background",
    });
    setSnapshot(null);
    setFallback(INITIAL_GEN_PROGRESS);
  }, [settle]);

  return {
    progress: snapshot ? snapshot.progress : fallback,
    running: inFlight,
    snapshot,
    run,
    cancel,
    reset,
  };
}
