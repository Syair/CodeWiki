"use client";

import { useCallback, useRef, useState } from "react";
import {
  INITIAL_GEN_PROGRESS,
  reduceGenEvent,
  resolveGenerationRequest,
  runGeneration,
  type GenOutcome,
  type GenProgress,
  type GenRequest,
} from "@/lib/wiki/gen-events";

/**
 * One generation run as React state: `run` streams /api/generate/page through
 * the pure reducer in gen-events.ts, `progress` is what a modal renders, and
 * `cancel` aborts the in-flight run (the route SIGTERMs the agent). The state
 * machine itself lives in gen-events.ts — this hook only owns the wiring.
 */
export function useGeneration(): {
  progress: GenProgress;
  running: boolean;
  run: (request: GenRequest) => Promise<GenOutcome>;
  cancel: () => void;
  reset: () => void;
} {
  const [progress, setProgress] = useState<GenProgress>(INITIAL_GEN_PROGRESS);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(async (request: GenRequest): Promise<GenOutcome> => {
    const effectiveRequest = resolveGenerationRequest(request);
    setProgress({
      ...INITIAL_GEN_PROGRESS,
      phase: "spawning",
      runAgent: {
        id: effectiveRequest.agentId,
        model: effectiveRequest.model || null,
        effort: effectiveRequest.effort || null,
      },
    });
    setRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const outcome = await runGeneration(effectiveRequest, {
        signal: controller.signal,
        onEvent: (ev) => setProgress((p) => reduceGenEvent(p, ev)),
      });
      if (!outcome.ok) {
        if (outcome.cancelled) {
          setProgress(INITIAL_GEN_PROGRESS);
        } else {
          // HTTP/transport failures produce no error event; reflect them.
          setProgress((p) =>
            p.phase === "error"
              ? p
              : { ...p, phase: "error", errorMessage: outcome.message },
          );
        }
      }
      return outcome;
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const reset = useCallback(() => setProgress(INITIAL_GEN_PROGRESS), []);

  return { progress, running, run, cancel, reset };
}
