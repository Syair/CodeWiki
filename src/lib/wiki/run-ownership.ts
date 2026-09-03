/**
 * Process-global ownership of long-lived runs (COD-201).
 *
 * Two stores needed the same six mechanics and each grew its own copy:
 * `run-store` (generation, Categorization, batch refresh) and `outline-state`
 * (Planning). The mechanics are:
 *
 *   - **process-global storage** anchored on `globalThis`, because a
 *     module-level Map is not a singleton under route-level bundling — /start
 *     and /state end up with divergent copies, and the UI reports "idle" while
 *     start refuses with a run nothing can see or cancel;
 *   - **run identity**, minted per run, so a superseded runner's straggling
 *     async work fails an identity check instead of writing over its
 *     replacement;
 *   - **AbortController lifecycle** — one token per project, aborted when it
 *     is replaced, cancelled, or evicted;
 *   - **heartbeat ownership** — an identity-gated, unref'd liveness timer that
 *     a superseded runner cannot keep alive;
 *   - **identity-gated writes**, via {@link OwnedRun.isCurrent};
 *   - **terminal retention** — a grace window, a TTL, and an LRU capacity cap,
 *     pruned lazily so no process-wide timer is needed and active runs are
 *     never evicted.
 *
 * What this Module deliberately does **not** own is phase semantics. It takes
 * an `isTerminal` predicate and asks nothing else: `run-store` rests in
 * complete/cancelled/error, while Planning has a richer machine in which
 * `review` is a *human-wait* state — in flight as far as retention is
 * concerned, however long the reviewer takes. Folding Planning's phases into
 * this Module would have made `review` terminal and let retention evict a
 * draft out from under the person reviewing it.
 *
 * Storage is `globalThis` and only `globalThis` — there is one Node process
 * per CodeWiki install (ADR-0011), so there is nothing for a pluggable backend
 * to be pluggable *for*.
 */

export type RunRetentionOptions = {
  /** Minimum time a terminal entry is retained regardless of capacity. */
  graceMs?: number;
  /** Maximum age of a terminal entry before lazy TTL cleanup. */
  ttlMs?: number;
  /** Soft cap for terminal entries; younger-than-grace ones may exceed it. */
  maxTerminalRuns?: number;
  /** Injectable wall clock, primarily for deterministic tests. */
  now?: () => number;
};

export const DEFAULT_RETENTION_GRACE_MS = 5 * 60_000;
export const DEFAULT_RETENTION_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_TERMINAL_RUNS = 128;

type Retention = {
  graceMs: number;
  ttlMs: number;
  maxTerminalRuns: number;
  now: () => number;
};

const baseRetention: Retention = {
  graceMs: DEFAULT_RETENTION_GRACE_MS,
  ttlMs: DEFAULT_RETENTION_TTL_MS,
  maxTerminalRuns: DEFAULT_MAX_TERMINAL_RUNS,
  now: () => Date.now(),
};

function finiteNonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function finitePositiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : fallback;
}

function normalizeRetention(
  value: Partial<Retention> | undefined,
  defaults: Retention,
): Retention {
  return {
    graceMs: finiteNonNegative(value?.graceMs, defaults.graceMs),
    ttlMs: finiteNonNegative(value?.ttlMs, defaults.ttlMs),
    maxTerminalRuns: Math.floor(
      finiteNonNegative(value?.maxTerminalRuns, defaults.maxTerminalRuns),
    ),
    now: typeof value?.now === "function" ? value.now : defaults.now,
  };
}

/** One project's owned run: the consumer's entry plus the shared mechanics. */
export type OwnedRun<TEntry> = {
  /** Monotonic identity; a replacement always mints a higher one. */
  runId: number;
  entry: TEntry;
  controller: AbortController;
  /** Optional while a hot-reloaded or evicted run is being disposed. */
  heartbeat?: ReturnType<typeof setInterval>;
  /** Monotonic terminal-retention metadata; never exposed to clients. */
  terminalAt?: number;
  /** Optional so runs left by an older module version can be migrated. */
  lastAccessOrder?: number;
};

/**
 * One-time seed used to adopt a store left under a pre-COD-201 global key.
 * The ownership registry remains the only live store after construction; the
 * seed exists solely so a hot reload does not make an already-running job
 * disappear when the shared ownership Module is introduced.
 */
export type RunOwnershipSeed<TEntry> = {
  runs: Map<string, OwnedRun<TEntry>>;
  nextRunId?: number;
  nextAccessOrder?: number;
  retention?: RunRetentionOptions;
};

type OwnershipState<TEntry> = {
  runs: Map<string, OwnedRun<TEntry>>;
  nextRunId?: number;
  nextAccessOrder?: number;
  retention?: Retention;
};

const globalRegistry = globalThis as unknown as {
  __codewikiRunOwnership?: Map<string, OwnershipState<unknown>>;
};
const registry: Map<string, OwnershipState<unknown>> =
  (globalRegistry.__codewikiRunOwnership ??= new Map());

export type RunOwnership<TEntry> = {
  /** Current wall clock under the configured retention policy. */
  now(): number;
  nowIso(): string;
  /** Read without pruning or touching recency — for internal bookkeeping. */
  peek(projectPath: string): OwnedRun<TEntry> | undefined;
  /** Read, pruning first and refreshing LRU recency. */
  get(projectPath: string): OwnedRun<TEntry> | undefined;
  /** Every owned run, for consumers that project the whole store. */
  all(): Map<string, OwnedRun<TEntry>>;
  /**
   * Install a run for a project, replacing whatever it owned: the outgoing
   * controller is aborted, its heartbeat stopped, and its payload disposed.
   */
  install(projectPath: string, entry: TEntry): OwnedRun<TEntry>;
  /**
   * Mint a fresh identity and cancellation token while keeping the entry. A
   * new controller *is* a new run, so anything still working under the old one
   * has been superseded and must stop writing.
   */
  renew(projectPath: string): OwnedRun<TEntry> | undefined;
  /**
   * Replace a *spent* cancellation token while keeping the run's identity —
   * for work that resumes inside an existing run rather than superseding it.
   * A token that is still live is returned untouched, so nothing working under
   * it is stopped, and the identity never moves, so no in-flight writer is
   * superseded. The counterpart to {@link renew}: a new controller is a new
   * run, a re-token is the same run picking up a fresh token.
   */
  retoken(projectPath: string): OwnedRun<TEntry> | undefined;
  /** Whether `runId` still owns this project — the identity gate for writes. */
  isCurrent(projectPath: string, runId: number): boolean;
  /** Re-evaluate retention metadata after the consumer changed a phase. */
  refreshTerminal(projectPath: string): void;
  /**
   * Start the project's liveness timer, replacing any existing one. `tick`
   * fires only while `runId` still owns the project; the timer is unref'd so
   * it cannot keep a test or short-lived process alive. Returns a stop
   * function that is itself identity-gated.
   */
  startHeartbeat(
    projectPath: string,
    intervalMs: number,
    tick: () => void,
  ): () => void;
  stopHeartbeat(projectPath: string): void;
  /** Abort, dispose, and forget a project's run. */
  remove(projectPath: string): void;
  /** Lazy retention pass; safe to call on every read. */
  prune(now?: number): void;
  configureRetention(options?: RunRetentionOptions): void;
  resetRetention(): void;
  clear(projectPath?: string): void;
};

export function createRunOwnership<TEntry>(config: {
  /**
   * Stable identity for this store. Used as the `globalThis` registry key, so
   * changing it orphans in-flight runs across a hot reload.
   */
  kind: string;
  /**
   * Whether an entry is resting. The *only* phase knowledge this Module takes,
   * and the reason Planning can keep `review` non-terminal.
   */
  isTerminal: (entry: TEntry) => boolean;
  /**
   * Terminal instant for an entry whose metadata a hot reload lost. Defaults
   * to "now", which errs toward keeping the entry visible.
   */
  terminalAt?: (entry: TEntry, now: number) => number;
  /**
   * Release the large payload an entry holds before it is evicted or
   * superseded. Mutates in place; small identity fields must survive so a
   * stale async callback still fails its identity check cleanly.
   */
  dispose?: (entry: TEntry) => void;
  /** Policy overrides; omitted fields take the shared defaults. */
  retention?: Omit<RunRetentionOptions, "now">;
  /** Adopt entries left under an older process-global registry key. */
  adoptLegacy?: () => RunOwnershipSeed<TEntry> | undefined;
}): RunOwnership<TEntry> {
  const defaults = normalizeRetention(config.retention, baseRetention);

  const state: OwnershipState<TEntry> = (() => {
    const existing = registry.get(config.kind) as OwnershipState<TEntry> | undefined;
    if (existing) return existing;
    const legacy = config.adoptLegacy?.();
    const created: OwnershipState<TEntry> = legacy
      ? {
          runs: legacy.runs,
          nextRunId: legacy.nextRunId,
          nextAccessOrder: legacy.nextAccessOrder,
          retention: legacy.retention
            ? normalizeRetention(legacy.retention, defaults)
            : undefined,
        }
      : { runs: new Map(), nextRunId: 1 };
    registry.set(config.kind, created as OwnershipState<unknown>);
    return created;
  })();

  // A dev hot reload can leave a store created by an older module version. The
  // old shape already has `runs`; newer fields stay optional and are
  // initialized lazily so existing in-flight work remains usable.
  if (!(state.runs instanceof Map)) state.runs = new Map();
  state.nextRunId = finitePositiveInteger(state.nextRunId, 1);
  state.nextAccessOrder = finitePositiveInteger(state.nextAccessOrder, 1);
  state.retention = normalizeRetention(state.retention, defaults);

  const now = (): number => {
    const clock = state.retention?.now;
    if (typeof clock !== "function") return Date.now();
    try {
      const value = clock();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  const nextAccessOrder = (): number => {
    const next = finiteNonNegative(state.nextAccessOrder, 0) + 1;
    state.nextAccessOrder = next;
    return next;
  };

  const touchAccess = (run: OwnedRun<TEntry>): void => {
    run.lastAccessOrder = nextAccessOrder();
  };

  const mintRunId = (): number => {
    const next = finitePositiveInteger(state.nextRunId, 1);
    state.nextRunId = next + 1;
    return next;
  };

  const stopTimer = (run: OwnedRun<TEntry>): void => {
    if (run.heartbeat === undefined) return;
    clearInterval(run.heartbeat);
    run.heartbeat = undefined;
  };

  /**
   * Everything a run holds beyond its entry. Called for eviction, replacement,
   * and explicit removal alike, so no path can leak a timer or leave an agent
   * child running behind an un-aborted controller.
   */
  const release = (run: OwnedRun<TEntry>): void => {
    stopTimer(run);
    if (!run.controller.signal.aborted) run.controller.abort();
    config.dispose?.(run.entry);
  };

  const markTerminal = (run: OwnedRun<TEntry>, at = now()): void => {
    if (!config.isTerminal(run.entry)) {
      run.terminalAt = undefined;
      return;
    }
    // The terminal instant is immutable for a run; reads only advance LRU.
    if (!Number.isFinite(run.terminalAt)) run.terminalAt = at;
    touchAccess(run);
  };

  const migrate = (run: OwnedRun<TEntry>, at: number): void => {
    if (!Number.isFinite(run.lastAccessOrder)) touchAccess(run);
    if (!Number.isFinite(run.runId)) run.runId = mintRunId();
    if (!config.isTerminal(run.entry)) {
      run.terminalAt = undefined;
      return;
    }
    if (Number.isFinite(run.terminalAt)) return;
    run.terminalAt = config.terminalAt?.(run.entry, at) ?? at;
  };

  const evict = (projectPath: string, run: OwnedRun<TEntry>): void => {
    // Identity-gate cleanup so a replacement run cannot lose its resources.
    if (state.runs.get(projectPath) !== run) return;
    const runId = run.runId;
    release(run);
    // Aborting can synchronously start a replacement from a listener. Re-check
    // both object and run identity before deleting.
    const current = state.runs.get(projectPath);
    if (current !== run || current.runId !== runId) return;
    state.runs.delete(projectPath);
  };

  const prune = (at = now()): void => {
    // Re-normalize on every lazy pass so a hot-reloaded or partially-written
    // policy cannot become an accidental no-op or a mass eviction.
    const retention = normalizeRetention(state.retention, defaults);
    state.retention = retention;

    const terminal: Array<[string, OwnedRun<TEntry>]> = [];
    for (const [projectPath, run] of state.runs) {
      migrate(run, at);
      if (!config.isTerminal(run.entry)) continue;
      terminal.push([projectPath, run]);
    }

    for (const [projectPath, run] of terminal) {
      const age = at - run.terminalAt!;
      if (age >= retention.ttlMs && age >= retention.graceMs) evict(projectPath, run);
    }

    const remaining = terminal.filter(([projectPath]) => state.runs.has(projectPath));
    if (remaining.length <= retention.maxTerminalRuns) return;
    // Capacity is a soft cap: a burst of completions may exceed it until each
    // entry has had its minimum poll window.
    remaining
      .filter(([, run]) => at - run.terminalAt! >= retention.graceMs)
      .sort(([, left], [, right]) => {
        const order = (left.lastAccessOrder ?? 0) - (right.lastAccessOrder ?? 0);
        return order !== 0 ? order : left.runId - right.runId;
      })
      .slice(0, Math.max(0, remaining.length - retention.maxTerminalRuns))
      .forEach(([projectPath, run]) => evict(projectPath, run));
  };

  return {
    now,
    nowIso: () => new Date(now()).toISOString(),

    peek: (projectPath) => state.runs.get(projectPath),

    get(projectPath) {
      prune();
      const run = state.runs.get(projectPath);
      if (!run) return undefined;
      markTerminal(run);
      if (!config.isTerminal(run.entry)) touchAccess(run);
      return run;
    },

    all: () => state.runs,

    install(projectPath, entry) {
      prune();
      const existing = state.runs.get(projectPath);
      if (existing) {
        release(existing);
        if (state.runs.get(projectPath) === existing) state.runs.delete(projectPath);
      }
      const run: OwnedRun<TEntry> = {
        runId: mintRunId(),
        entry,
        controller: new AbortController(),
        lastAccessOrder: nextAccessOrder(),
      };
      state.runs.set(projectPath, run);
      markTerminal(run);
      return run;
    },

    renew(projectPath) {
      const run = state.runs.get(projectPath);
      if (!run) return undefined;
      stopTimer(run);
      if (!run.controller.signal.aborted) run.controller.abort();
      run.controller = new AbortController();
      run.runId = mintRunId();
      // A replacement run is not terminal history. Clearing the metadata here
      // — before the consumer's phase transition — closes the window in which
      // lazy cleanup could evict the state between those two synchronous
      // calls.
      run.terminalAt = undefined;
      touchAccess(run);
      return run;
    },

    retoken(projectPath) {
      const run = state.runs.get(projectPath);
      if (!run) return undefined;
      // Only a spent token is replaced. Handing back a live one is the whole
      // point: the caller wants *a* usable token, not a new run, and every
      // lane still holding this one keeps working.
      if (run.controller.signal.aborted) run.controller = new AbortController();
      // Resuming work restarts the retention clock exactly as `renew` does —
      // the next read re-stamps it if the phase is still terminal — so lazy
      // cleanup cannot evict a run while its retry is in flight.
      run.terminalAt = undefined;
      touchAccess(run);
      return run;
    },

    isCurrent: (projectPath, runId) => state.runs.get(projectPath)?.runId === runId,

    refreshTerminal(projectPath) {
      const run = state.runs.get(projectPath);
      if (run) markTerminal(run);
    },

    startHeartbeat(projectPath, intervalMs, tick) {
      const run = state.runs.get(projectPath);
      if (!run) return () => {};
      stopTimer(run);
      const runId = run.runId;
      const timer = setInterval(() => {
        const current = state.runs.get(projectPath);
        if (!current || current.runId !== runId) {
          // Superseded: stop the timer this closure owns, never the
          // replacement's.
          if (current?.heartbeat === timer) stopTimer(current);
          else clearInterval(timer);
          return;
        }
        tick();
      }, intervalMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      run.heartbeat = timer;
      return () => {
        const current = state.runs.get(projectPath);
        if (current?.runId === runId && current.heartbeat === timer) stopTimer(current);
        else clearInterval(timer);
      };
    },

    stopHeartbeat(projectPath) {
      const run = state.runs.get(projectPath);
      if (run) stopTimer(run);
    },

    remove(projectPath) {
      const run = state.runs.get(projectPath);
      if (!run) return;
      release(run);
      if (state.runs.get(projectPath) === run) state.runs.delete(projectPath);
    },

    prune,

    configureRetention(options = {}) {
      state.retention = normalizeRetention(
        {
          ...(state.retention ?? defaults),
          ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
          ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
          ...(options.maxTerminalRuns === undefined
            ? {}
            : { maxTerminalRuns: options.maxTerminalRuns }),
          ...(options.now === undefined ? {} : { now: options.now }),
        },
        defaults,
      );
      prune();
    },

    resetRetention() {
      state.retention = { ...defaults };
    },

    clear(projectPath) {
      if (projectPath) {
        const run = state.runs.get(projectPath);
        if (!run) return;
        release(run);
        state.runs.delete(projectPath);
        return;
      }
      for (const run of state.runs.values()) release(run);
      state.runs.clear();
    },
  };
}
