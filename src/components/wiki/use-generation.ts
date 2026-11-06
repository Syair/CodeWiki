"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  INITIAL_GEN_PROGRESS,
  type GenOutcome,
  type GenProgress,
  type GenRequest,
} from "@/lib/wiki/generation/gen-events";
import {
  genRequestBody,
  genRunClient,
  type GenStart,
} from "@/lib/wiki/generation/gen-run-client";
import {
  genOutcomeFromSnapshot,
  type GenRunSnapshot,
} from "@/lib/wiki/generation/gen-run-snapshot";
import { useProcessRun } from "./use-process-run";

const DETACHED: GenOutcome = {
  ok: false,
  cancelled: false,
  message: "Detached — the run continues in the background",
};

/**
 * One generation run as React state, backed by the process-owned store
 * (COD-195). Transport, reattachment, polling tolerance, eviction, and
 * cancellation belong to `useProcessRun` (COD-196); this Adapter maps the
 * snapshot into what a modal renders — `progress`, which the server folds
 * from the run's events — and resolves the promise `run` handed out.
 *
 * The run outlives this hook. Unmounting stops the polling, not the agent —
 * navigate away and back and the reattach picks the run back up mid-flight,
 * which is the whole point of the store.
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
  /**
   * Called with how every run this hook follows ended, whether this surface
   * started it or reattached to it in flight, so a surface that answers an
   * ending (a Checkout refusal's confirm step, ADR-0059) answers a reattached
   * run's as it does its own.
   */
  onOutcome?: (outcome: GenOutcome) => void;
}): {
  progress: GenProgress;
  running: boolean;
  /** What the followed run is producing, or null when idle. */
  target: GenRunSnapshot["target"] | null;
  run: (request: GenStart) => Promise<GenOutcome>;
  cancel: () => void;
  reset: () => void;
} {
  /** Progress with no snapshot behind it: a start or a loss that produced none. */
  const [fallback, setFallback] = useState<GenProgress>(INITIAL_GEN_PROGRESS);
  /** Resolves the promise `run` handed out, once the run reaches terminal. */
  const settleRef = useRef<((outcome: GenOutcome) => void) | null>(null);
  const onOutcomeRef = useRef(options?.onOutcome);
  useEffect(() => {
    onOutcomeRef.current = options?.onOutcome;
  });

  const settle = useCallback((outcome: GenOutcome) => {
    const resolve = settleRef.current;
    settleRef.current = null;
    resolve?.(outcome);
  }, []);

  /** A run ended: resolve the promise `run` handed out and tell the surface. */
  const end = useCallback(
    (outcome: GenOutcome) => {
      settle(outcome);
      onOutcomeRef.current?.(outcome);
    },
    [settle],
  );

  const process = useProcessRun<GenRunSnapshot, GenRequest>({
    client: genRunClient,
    label: "generation run",
    attach: options?.attach,
    // The snapshot→outcome fold is the whole feature-specific mapping.
    onTerminal: (snapshot) => {
      const outcome = genOutcomeFromSnapshot(snapshot);
      if (outcome) end(outcome);
    },
    onLost: ({ message }) => {
      setFallback((p) => ({ ...p, phase: "error", errorMessage: message }));
      end({ ok: false, cancelled: false, message });
    },
  });

  // Unmounting detaches; the run keeps going server-side. Resolve whatever
  // `run` handed out so its awaiting closure is not retained forever.
  useEffect(() => () => settle(DETACHED), [settle]);

  const { snapshot, start, cancel: cancelRun, detach } = process;

  const run = useCallback(
    async (request: GenStart): Promise<GenOutcome> => {
      const started = await start(genRequestBody(request));
      if (!started.ok) {
        setFallback({
          ...INITIAL_GEN_PROGRESS,
          phase: "error",
          errorMessage: started.error,
        });
        const outcome: GenOutcome = { ok: false, cancelled: false, message: started.error };
        onOutcomeRef.current?.(outcome);
        return outcome;
      }
      setFallback(INITIAL_GEN_PROGRESS);
      const terminal = genOutcomeFromSnapshot(started.data);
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
    [start],
  );

  // Stops the project's run (DELETE), whichever surface started it — bind it
  // only to an explicit "Cancel" control. Closing or unmounting a surface must
  // not call it: the run outliving the surface is the case the store exists
  // for, and `reset` is how a surface stops following without stopping.
  const cancel = useCallback(() => {
    void cancelRun();
  }, [cancelRun]);

  const reset = useCallback(() => {
    settle(DETACHED);
    detach();
    setFallback(INITIAL_GEN_PROGRESS);
  }, [detach, settle]);

  return {
    progress: snapshot ? snapshot.progress : fallback,
    // Include the start window: the process hook owns the same run before its
    // first snapshot arrives, so consumers must not allow a second start then.
    running: process.running,
    target: snapshot?.target ?? null,
    run,
    cancel,
    reset,
  };
}
