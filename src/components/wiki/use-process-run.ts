"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionFailure, ActionResult } from "@/lib/http/action-result";
import type { RunClient } from "@/lib/runs/run-client";
import { isRunInFlight, type RunPhase, type RunRead } from "@/lib/runs/run-model";

/**
 * The browser half of a process-owned run (COD-195, COD-196).
 *
 * `run-client` is the transport — three verbs against one endpoint. This is the
 * *lifecycle* above it, shared by Page generation, Categorization, and Drift
 * batch refresh: each reattaches on mount, polls while a run works, tolerates a
 * dropped request, notices an evicted snapshot, cancels, and acts once when a
 * run reaches terminal.
 *
 * The rules:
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
 *   - **reads apply in the order they were issued.** A poll fires every
 *     {@link RUN_POLL_MS} whether or not the last one answered, and start,
 *     cancel and reread read too, so answers can arrive out of order. A
 *     snapshot read before the one last applied is dropped: a late poll for an
 *     earlier run must not replace the run on screen, which a Cancel would then
 *     name. A failed read applies nothing, so it never hides an older snapshot
 *     still on its way (COD-327).
 *
 * Each feature Adapter maps `snapshot` into its own view state and outcome, and
 * owns nothing else.
 */

/** Matches the cadence of every process-owned run surface. */
export const RUN_POLL_MS = 1_000;

/** Consecutive failed polls tolerated before a run is reported as lost. */
export const MAX_RUN_POLL_FAILURES = 5;

/** The lifecycle fields this Module reads; every `RunCore` snapshot has them. */
type ProcessRunSnapshot = { id: string; phase: RunPhase };

/** Why a client stopped following a run it was watching. */
type RunLostReason =
  /** {@link MAX_RUN_POLL_FAILURES} consecutive transport failures. */
  | "transport"
  /** The server had no snapshot to return — retention evicted it. */
  | "evicted";

export type ProcessRunLoss = { message: string; reason: RunLostReason };

type UseProcessRunOptions<TSnapshot extends ProcessRunSnapshot, TStart> = {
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
  /** Unlike attach, this target check also applies to live and terminal snapshots. */
  matches?: (snapshot: TSnapshot) => boolean;
  /** Read-only summaries can follow a successor. Actions stay with the run shown. */
  followLatest?: boolean;
  /** Fired at most once per run identity, and never for a mount-adopted run. */
  onTerminal?: (snapshot: TSnapshot) => void;
  /** Fired when the run can no longer be followed. */
  onLost?: (loss: ProcessRunLoss) => void;
};

type ProcessRunHandle<TSnapshot extends ProcessRunSnapshot, TStart> = {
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
  /** A conflict that leaves the same proposal in place is a refusal. */
  start(body: TStart, replacingId?: string): Promise<ActionResult<TSnapshot>>;
  /** Stop the run shown (DELETE), whichever surface started it. */
  cancel(): Promise<void>;
  /**
   * Read the run again and adopt it as on mount, under `attach`. For a
   * surface that detached after an outcome it could not confirm; the read is
   * returned, so a failure is the surface's to report and retry.
   */
  reread(): Promise<ActionResult<RunRead<TSnapshot>>>;
  /** Stop following without stopping the run. */
  detach(): void;
};

export function useProcessRun<TSnapshot extends ProcessRunSnapshot, TStart>(
  options: UseProcessRunOptions<TSnapshot, TStart>,
): ProcessRunHandle<TSnapshot, TStart> {
  const { client, label, followLatest = false } = options;
  const [snapshot, setSnapshot] = useState<TSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [observedAt, setObservedAt] = useState<number | null>(null);

  // Latest-callback refs, synced on every commit so the mount effect below
  // sees the current predicate without re-running and re-reading.
  const attachRef = useRef(options.attach);
  const matchesRef = useRef(options.matches);
  const onTerminalRef = useRef(options.onTerminal);
  const onLostRef = useRef(options.onLost);
  useEffect(() => {
    attachRef.current = options.attach;
    matchesRef.current = options.matches;
    onTerminalRef.current = options.onTerminal;
    onLostRef.current = options.onLost;
  });

  const failuresRef = useRef(0);
  /** The number of the latest read issued, and of the latest one whose answer was applied. */
  const issuedRef = useRef(0);
  const appliedRef = useRef(0);
  const issue = useCallback(() => ++issuedRef.current, []);
  /** Whether read `ticket` was issued before the last snapshot applied. */
  const stale = useCallback((ticket: number) => ticket < appliedRef.current, []);
  /** Whether the snapshot read `ticket` returned is still news; claims it when it is. */
  const fresh = useCallback((ticket: number) => {
    if (stale(ticket)) return false;
    appliedRef.current = ticket;
    return true;
  }, [stale]);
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
    (next: TSnapshot | null, expectedId: string | undefined, ticket: number) => {
      if (!fresh(ticket)) return;
      if (!next || (expectedId !== undefined && next.id !== expectedId) || matchesRef.current?.(next) === false) {
        lose(`The ${label} is no longer available.`, "evicted");
        return;
      }
      observe(next, "live");
    },
    [fresh, label, lose, observe],
  );

  const inFlight = snapshot ? isRunInFlight(snapshot.phase) : false;

  const adoptRead = useCallback(
    (result: ActionResult<RunRead<TSnapshot>>, ticket: number) => {
      if (!result.ok || !result.data.run || matchesRef.current?.(result.data.run) === false) return;
      const adopt = attachRef.current ?? ((s: TSnapshot) => isRunInFlight(s.phase));
      // Claimed only for a snapshot it adopts: an empty or refused read applies nothing.
      if (adopt(result.data.run) && fresh(ticket)) observe(result.data.run, "attach");
    },
    [observe, fresh],
  );

  // Reattach on mount: the run may have been started before this component
  // last unmounted, which is the whole point of the store.
  useEffect(() => {
    let active = true;
    const ticket = issue();
    void client.read().then((result) => {
      if (active) adoptRead(result, ticket);
    });
    return () => {
      active = false;
    };
  }, [client, adoptRead, issue]);

  const expectedId = followLatest ? undefined : snapshot?.id;
  useEffect(() => {
    if (!inFlight) return;
    failuresRef.current = 0;
    let active = true;
    const interval = setInterval(() => {
      const ticket = issue();
      void client.read(expectedId).then((result) => {
        if (!active) return;
        if (!result.ok) {
          // Counted apart from the snapshots: a failure after a newer success says nothing.
          if (stale(ticket)) return;
          failuresRef.current += 1;
          if (failuresRef.current < MAX_RUN_POLL_FAILURES) return;
          lose(result.error, "transport");
          return;
        }
        if (stale(ticket)) return;
        failuresRef.current = 0;
        consume(result.data.run, expectedId, ticket);
      });
    }, RUN_POLL_MS);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [client, inFlight, expectedId, lose, consume, issue, stale]);

  const start = useCallback(
    async (body: TStart, replacingId?: string): Promise<ActionResult<TSnapshot>> => {
      setStarting(true);
      setError(null);
      const ticket = issue();
      try {
        const started = await client.start(body);
        if (!started.ok) {
          // A duplicate start means another caller installed the run between
          // this client's read and POST. Re-read only that explicit conflict and
          // adopt it when the surface's target predicate agrees. A 400/500 (or a
          // conflict with no retained run) is still the original start error;
          // absence is not evidence of eviction.
          if (started.status === 409) {
            const reread = issue();
            const current = await client.read();
            if (current.ok && current.data.run && current.data.run.id !== replacingId) {
              const adopt =
                attachRef.current ?? ((s: TSnapshot) => isRunInFlight(s.phase));
              if (matchesRef.current?.(current.data.run) !== false && adopt(current.data.run) && fresh(reread)) {
                observe(current.data.run, "live");
                return { ok: true, data: current.data.run };
              }
            }
          }
          setError(started.error);
          return started satisfies ActionFailure;
        }
        if (!started.data || matchesRef.current?.(started.data) === false) {
          const error = `The ${label} was started for a different target.`;
          if (fresh(ticket)) lose(error, "evicted");
          return { ok: false, error };
        }
        if (fresh(ticket)) observe(started.data, "live");
        return started;
      } finally {
        // A 409 reattachment is part of the start transaction. Keeping this
        // true through the follow-up GET closes the window for another click.
        setStarting(false);
      }
    },
    [client, observe, issue, fresh, label, lose],
  );

  const cancel = useCallback(async () => {
    if (!snapshot) return;
    const ticket = issue();
    const result = await client.cancel(snapshot);
    if (result.ok) consume(result.data.run, snapshot.id, ticket);
    else if (!stale(ticket)) setError(result.error);
  }, [client, consume, snapshot, issue, stale]);

  const reread = useCallback(async () => {
    const ticket = issue();
    const result = await client.read(expectedId);
    if (result.ok && result.data.run) {
      const { run } = result.data;
      if ((expectedId !== undefined && run.id !== expectedId) || matchesRef.current?.(run) === false) {
        return { ok: true as const, data: { run: null } };
      }
    }
    adoptRead(result, ticket);
    return result;
  }, [client, adoptRead, issue, expectedId]);

  const detach = useCallback(() => {
    appliedRef.current = issue();
    setSnapshot(null);
    setError(null);
    setObservedAt(null);
  }, [issue]);

  return {
    snapshot,
    running: starting || inFlight,
    starting,
    error,
    observedAt,
    start,
    cancel,
    reread,
    detach,
  };
}
