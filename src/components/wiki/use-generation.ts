"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  INITIAL_GEN_PROGRESS,
  resolveGenerationRequest,
  type GenOutcome,
  type GenProgress,
  type GenRequest,
} from "@/lib/wiki/generate/gen-events";
import { genRunClient, isGenRunTransportError } from "@/lib/wiki/generate/gen-run-client";
import {
  genOutcomeFromSnapshot,
  type GenRunSnapshot,
} from "@/lib/wiki/generate/gen-run-snapshot";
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
 * snapshot into what a modal renders — `progress`, unchanged from the
 * streaming implementation because the server folds events with the same
 * reducer — and resolves the promise `run` handed out.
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
}): {
  progress: GenProgress;
  running: boolean;
  /** The process-owned snapshot behind `progress`, or null when idle. */
  snapshot: GenRunSnapshot | null;
  run: (request: GenRequest) => Promise<GenOutcome>;
  cancel: () => void;
  reset: () => void;
} {
  /** Progress with no snapshot behind it: a start or a loss that produced none. */
  const [fallback, setFallback] = useState<GenProgress>(INITIAL_GEN_PROGRESS);
  /** Resolves the promise `run` handed out, once the run reaches terminal. */
  const settleRef = useRef<((outcome: GenOutcome) => void) | null>(null);

  const settle = useCallback((outcome: GenOutcome) => {
    const resolve = settleRef.current;
    settleRef.current = null;
    resolve?.(outcome);
  }, []);

  const process = useProcessRun<GenRunSnapshot, GenRequest>({
    client: genRunClient,
    label: "generation run",
    attach: options?.attach,
    // The snapshot→outcome fold is the whole feature-specific mapping.
    onTerminal: (snapshot) => {
      const outcome = genOutcomeFromSnapshot(snapshot);
      if (outcome) settle(outcome);
    },
    onLost: ({ message }) => {
      setFallback((p) => ({ ...p, phase: "error", errorMessage: message }));
      settle({ ok: false, cancelled: false, message });
    },
  });

  // Unmounting detaches; the run keeps going server-side. Resolve whatever
  // `run` handed out so its awaiting closure is not retained forever.
  useEffect(() => () => settle(DETACHED), [settle]);

  const { snapshot, start, cancel: cancelRun, detach } = process;

  const run = useCallback(
    async (request: GenRequest): Promise<GenOutcome> => {
      const started = await start(resolveGenerationRequest(request));
      if (isGenRunTransportError(started)) {
        setFallback({
          ...INITIAL_GEN_PROGRESS,
          phase: "error",
          errorMessage: started.message,
        });
        return { ok: false, cancelled: false, message: started.message };
      }
      setFallback(INITIAL_GEN_PROGRESS);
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
    [start],
  );

  // Detaches this hook from the run; it does not stop it. Closing a modal on a
  // working agent is the case the store exists for — `cancel` is the button
  // that means "stop".
  // Stable identity, deliberately: consumers gate effects on `cancel`, so an
  // inline closure here re-fires them on every render — one DELETE per render
  // for a modal that merely sits closed.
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
    snapshot,
    run,
    cancel,
    reset,
  };
}
