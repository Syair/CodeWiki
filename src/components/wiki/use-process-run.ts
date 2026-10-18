"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  isRunTransportError,
  type RunClient,
  type RunTransportError,
} from "@/lib/wiki/runtime/run-client";
import { isRunInFlight, type RunPhase } from "@/lib/wiki/runtime/run-store";

/**
 * The browser half of a process-owned run (COD-195, COD-196).
 *
 * `run-client` is the transport — three verbs against one endpoint. This is the
 * *lifecycle* above it, and it is the part three surfaces had each written for
 * themselves: Page generation, Categorization, and Drift batch refresh all
 * reattach on mount, poll while a run works, tolerate a dropped request, notice
 * an evicted snapshot, cancel, and act once when a run reaches terminal. They
 * did not agree — Drift carried its own GET/DELETE and tolerated *zero* poll
 * failures, so a single dropped request during a multi-minute batch surfaced as
 * an error the other two would have ridden out.
 *
 * The rules, now stated once:
 *
 *   - **the run outlives the component.** Unmounting detaches this client; the
 *     Agent keeps working. Remounting adopts an eligible in-flight run, which
 *     is the entire reason the server owns the run at all.
 *   - **{@link MAX_RUN_POLL_FAILURES} consecutive** failed polls before a run
 *     is called lost. One dropped request must not tear a UI down; a
 *     dev-server restart must not leave it spinning forever. The counter
 *     resets on any success — the tolerance is for a blip, not a budget.
 *   - **a missing snapshot is not a result.** Retention can evict a terminal
 *     run before a slow client reads it; saying so beats reporting an outcome
 *     nobody observed.
 *   - **terminal side effects run at most once per run identity.** A poll that
 *     lands twice on the same finished run must not refresh the router twice.
 *   - **a run adopted on mount is already terminal history.** It is rendered,
 *     but its terminal effect is not re-fired: it belongs to whoever was
 *     watching when it finished.
 *
 * Each feature Adapter maps `snapshot` into its own view state and outcome, and
 * owns nothing else.
 */

/** Matches the cadence of every process-owned run surface. */
export const RUN_POLL_MS = 1_000;

/** Consecutive failed polls tolerated before a run is reported as lost. */
export const MAX_RUN_POLL_FAILURES = 5;

/** The lifecycle fields this Module reads; every `RunCore` snapshot has them. */
export type ProcessRunSnapshot = { id: string; phase: RunPhase };

/** Why a client stopped following a run it was watching. */
export type RunLostReason =
  /** {@link MAX_RUN_POLL_FAILURES} consecutive transport failures. */
  | "transport"
  /** The server had no snapshot to return — retention evicted it. */
  | "evicted";

export type ProcessRunLoss = { message: string; reason: RunLostReason };

export type UseProcessRunOptions<TSnapshot extends ProcessRunSnapshot, TStart> = {
  client: RunClient<TSnapshot, TStart>;
  /**
   * How this run is named in a lost-run message — "generation run",
   * "categorization run". The only feature-specific string the Module holds.
   */
  label: string;
  /**
   * Whether to adopt the run found on mount. Defaults to in-flight runs only:
   * a surface that reopens after a run finished should start clean rather than
   * replay a stale result. A surface bound to one Page should also compare the
   * run's target, so it does not adopt a run started elsewhere.
   */
  attach?: (snapshot: TSnapshot) => boolean;
  /** Fired at most once per run identity, and never for a mount-adopted run. */
  onTerminal?: (snapshot: TSnapshot) => void;
  /** Fired when the run can no longer be followed. */
  onLost?: (loss: ProcessRunLoss) => void;
};

export type ProcessRunHandle<TSnapshot extends ProcessRunSnapshot, TStart> = {
  /** The server's snapshot, or null when this client is idle or detached. */
  snapshot: TSnapshot | null;
  /** In flight per the snapshot, or a start still in the air. */
  running: boolean;
  /** True only for the window between issuing a start and its response. */
  starting: boolean;
  /** Set when transport gave up or the run was lost; cleared by a new start. */
  error: string | null;
  /** `Date.now()` of the most recent successful read, for freshness readouts. */
  observedAt: number | null;
  start(body: TStart): Promise<TSnapshot | RunTransportError>;
  cancel(): Promise<void>;
  /** Read once, out of band with the poll (a manual refresh button). */
  refresh(): Promise<void>;
  /** Stop following without stopping the run. */
  detach(): void;
};

export function useProcessRun<TSnapshot extends ProcessRunSnapshot, TStart>(
  options: UseProcessRunOptions<TSnapshot, TStart>,
): ProcessRunHandle<TSnapshot, TStart> {
  const { client, label } = options;
  const [snapshot, setSnapshot] = useState<TSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [observedAt, setObservedAt] = useState<number | null>(null);

  // Latest-callback refs, synced on every commit so the mount effect below
  // sees the current predicate without re-running and re-reading.
  const attachRef = useRef(options.attach);
  const onTerminalRef = useRef(options.onTerminal);
  const onLostRef = useRef(options.onLost);
  useEffect(() => {
    attachRef.current = options.attach;
    onTerminalRef.current = options.onTerminal;
    onLostRef.current = options.onLost;
  });

  const failuresRef = useRef(0);
  /** Run identities whose terminal snapshot this client has already acted on. */
  const observedTerminalRef = useRef<string | null>(null);

  const observe = useCallback(
    (next: TSnapshot | null, origin: "attach" | "live") => {
      setObservedAt(Date.now());
      setSnapshot(next);
      if (!next || isRunInFlight(next.phase)) return;
      if (observedTerminalRef.current === next.id) return;
      // Claim the identity either way: a mount-adopted terminal run is history
      // this client is only rendering, and a later poll must not decide it is
      // news.
      observedTerminalRef.current = next.id;
      if (origin === "attach") return;
      onTerminalRef.current?.(next);
    },
    [],
  );

  const lose = useCallback((message: string, reason: RunLostReason) => {
    setSnapshot(null);
    setError(message);
    onLostRef.current?.({ message, reason });
  }, []);

  const consume = useCallback(
    (result: { run: TSnapshot | null } | RunTransportError, origin: "attach" | "live") => {
      if (isRunTransportError(result)) {
        setError(result.message);
        return;
      }
      if (!result.run) {
        lose(`The ${label} is no longer available.`, "evicted");
        return;
      }
      observe(result.run, origin);
    },
    [label, lose, observe],
  );

  const inFlight = snapshot ? isRunInFlight(snapshot.phase) : false;

  // Reattach on mount: the run may have been started before this component
  // last unmounted, which is the whole point of the store.
  useEffect(() => {
    let active = true;
    void client.read().then((result) => {
      if (!active || isRunTransportError(result) || !result.run) return;
      const adopt = attachRef.current ?? ((s: TSnapshot) => isRunInFlight(s.phase));
      if (adopt(result.run)) observe(result.run, "attach");
    });
    return () => {
      active = false;
    };
  }, [client, observe]);

  useEffect(() => {
    if (!inFlight) return;
    failuresRef.current = 0;
    let active = true;
    const interval = setInterval(() => {
      void client.read().then((result) => {
        if (!active) return;
        if (isRunTransportError(result)) {
          failuresRef.current += 1;
          if (failuresRef.current < MAX_RUN_POLL_FAILURES) return;
          lose(result.message, "transport");
          return;
        }
        failuresRef.current = 0;
        if (!result.run) {
          lose(`The ${label} is no longer available.`, "evicted");
          return;
        }
        observe(result.run, "live");
      });
    }, RUN_POLL_MS);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [client, inFlight, snapshot?.id, label, lose, observe]);

  const start = useCallback(
    async (body: TStart): Promise<TSnapshot | RunTransportError> => {
      setStarting(true);
      setError(null);
      try {
        const started = await client.start(body);
        if (isRunTransportError(started)) {
          // A duplicate start means another caller installed the run between
          // this client's read and POST. Re-read only that explicit conflict and
          // adopt it when the surface's target predicate agrees. A 400/500 (or a
          // conflict with no retained run) is still the original start error;
          // absence is not evidence of eviction.
          if (started.httpStatus === 409) {
            const current = await client.read();
            if (!isRunTransportError(current) && current.run) {
              const adopt =
                attachRef.current ?? ((s: TSnapshot) => isRunInFlight(s.phase));
              if (adopt(current.run)) {
                observe(current.run, "live");
                return current.run;
              }
            }
          }
          setError(started.message);
          return started;
        }
        observe(started, "live");
        return started;
      } finally {
        // A 409 reattachment is part of the start transaction. Keeping this
        // true through the follow-up GET closes the window for another click.
        setStarting(false);
      }
    },
    [client, observe],
  );

  const cancel = useCallback(async () => {
    consume(await client.cancel(), "live");
  }, [client, consume]);

  const refresh = useCallback(async () => {
    consume(await client.read(), "live");
  }, [client, consume]);

  const detach = useCallback(() => {
    setSnapshot(null);
    setError(null);
    setObservedAt(null);
  }, []);

  return {
    snapshot,
    running: starting || inFlight,
    starting,
    error,
    observedAt,
    start,
    cancel,
    refresh,
    detach,
  };
}
