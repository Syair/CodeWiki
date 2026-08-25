/**
 * The process-owned run: one lifecycle, shared by every long operation whose
 * progress has to survive the browser navigating away.
 *
 * Three operations grew this shape independently — Drift batch refresh
 * (`refresh-run`), Page generation (`gen-run`), and Categorization
 * (`categorize-run-store`) — and by the third the copies had already drifted:
 * `refresh-run` evicted terminal snapshots on grace + TTL + LRU, `gen-run` on
 * TTL alone. An eviction policy that differs per operation is a bug surface,
 * not a feature, so it lives here once.
 *
 * What every consumer gets:
 *
 *   - a `globalThis`-anchored store, so a dev hot reload does not orphan a
 *     running agent
 *   - one in-flight run per project, keyed by project path; a second start is
 *     refused and handed the in-flight snapshot to attach to
 *   - a store-owned `AbortController`, so cancellation is an explicit user
 *     action rather than an accident of the HTTP request ending
 *   - identity-gated writes: a pipeline that resumes from an await after its
 *     run was superseded drops the write instead of landing it on whatever run
 *     holds the slot now
 *   - a heartbeat, so a client can tell "working" from "wedged"
 *   - retention: terminal snapshots stay pollable long enough for a client to
 *     read the final result, then age out
 *
 * What a consumer supplies: the operation-specific detail carried on the
 * snapshot, and the work itself.
 *
 * State is ephemeral by design, matching ADR-0011's decision for Planning
 * drafts: a server restart drops everything not already written to
 * `.codewiki/`.
 */

import type { Agent } from "@/lib/agents";

export type RunPhase =
  | "running"
  | "cancelling"
  | "complete"
  | "cancelled"
  | "error";

/** Lifecycle fields every run snapshot carries, whatever the operation. */
export type RunCore = {
  id: string;
  projectPath: string;
  phase: RunPhase;
  agent: { id: string; model: string | null; effort: string | null };
  startedAt: string;
  updatedAt: string;
  lastActivityAt: string;
  heartbeatAt: string;
  error?: string;
};

/**
 * The public snapshot: lifecycle plus the operation's own fields, flattened
 * rather than nested under a `detail` key. Nesting would have been tidier here
 * and worse everywhere else — `snapshot.pages` and `snapshot.progress` are
 * what clients, tests, and the wire format already say.
 */
export type RunSnapshot<TDetail> = RunCore & TDetail;

export function isRunInFlight(phase: RunPhase): boolean {
  return phase === "running" || phase === "cancelling";
}

export function isRunTerminal(phase: RunPhase): boolean {
  return !isRunInFlight(phase);
}

/** The handle an operation uses to report progress back into its snapshot. */
export type RunContext<TDetail> = {
  /** Aborted by `cancel`, never by a client disconnect. */
  signal: AbortSignal;
  /** True while this run still owns its project's slot. */
  isCurrent(): boolean;
  /**
   * Mutate the snapshot and stamp activity. A no-op once the run has been
   * superseded, so callers never need their own identity check.
   */
  update(mutate: (snapshot: RunSnapshot<TDetail>) => void): void;
  /**
   * Record a failure for a run that reports its own errors and then returns
   * normally — an event-driven pipeline does not signal failure by throwing.
   * The run resolves to `error` with this message.
   */
  markError(message: string): void;
};

export type RunRetentionOptions = {
  /** Minimum time a terminal snapshot is pollable, regardless of capacity. */
  graceMs?: number;
  /** Maximum age of a terminal snapshot before lazy TTL cleanup. */
  ttlMs?: number;
  /** Soft cap for terminal snapshots; younger-than-grace runs may exceed it. */
  maxTerminalRuns?: number;
  /** Injectable wall clock, primarily for deterministic tests. */
  now?: () => number;
};

type Retention = {
  graceMs: number;
  ttlMs: number;
  maxTerminalRuns: number;
  now: () => number;
};

export const DEFAULT_RETENTION_GRACE_MS = 5 * 60_000;
export const DEFAULT_RETENTION_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_TERMINAL_RUNS = 128;
const DEFAULT_HEARTBEAT_MS = 5_000;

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

type InternalRun<TDetail> = {
  snapshot: RunSnapshot<TDetail>;
  controller: AbortController;
  /** Optional while a hot-reloaded/evicted run is being disposed. */
  heartbeat?: ReturnType<typeof setInterval>;
  /** Monotonic terminal-retention metadata; never exposed to clients. */
  terminalAt?: number;
  /** Optional so runs left by an older module version can be migrated. */
  lastAccessOrder?: number;
  /** Set by `markError`; decides the terminal phase on a clean return. */
  pendingError?: string;
};

type StoreState<TDetail> = {
  runs: Map<string, InternalRun<TDetail>>;
  nextId?: number;
  nextAccessOrder?: number;
  retention?: Retention;
};

const globalStores = globalThis as unknown as {
  __codewikiRunStores?: Map<string, StoreState<unknown>>;
};
const registry: Map<string, StoreState<unknown>> = (globalStores.__codewikiRunStores ??=
  new Map());

export type StartRunResult<TDetail> =
  | { ok: true; snapshot: RunSnapshot<TDetail> }
  /** A run is already in flight for this project; attach to it instead. */
  | { ok: false; snapshot: RunSnapshot<TDetail> };

export type RunStore<TDetail, TInput> = {
  start(
    input: TInput,
    deps?: {
      heartbeatMs?: number;
      now?: () => number;
      retention?: Omit<RunRetentionOptions, "now">;
      /** Replaces the configured work; the injection seam for tests. */
      execute?: (input: TInput, ctx: RunContext<TDetail>) => Promise<void>;
    },
  ): StartRunResult<TDetail>;
  get(projectPath: string): RunSnapshot<TDetail> | null;
  cancel(projectPath: string): RunSnapshot<TDetail> | null;
  /** Override retention policy/clock for deterministic tests or a host. */
  configureRetention(options?: RunRetentionOptions): void;
  /** Restore defaults after a test that configured the process-global store. */
  resetRetention(): void;
  /** Test-only cleanup for the process-global store. */
  clear(projectPath?: string): void;
};

export function createRunStore<TDetail, TInput extends { cwd: string; agent: Agent }>(config: {
  /**
   * Stable identity for this operation's store. Used as the `globalThis`
   * registry key and the run-id prefix, so changing it orphans in-flight runs
   * across a hot reload.
   */
  kind: string;
  /** The operation's own snapshot fields at the moment a run starts. */
  initialDetail: (input: TInput) => TDetail;
  /** The work. Progress is reported through `ctx`, not by resolving. */
  execute: (input: TInput, ctx: RunContext<TDetail>) => Promise<void>;
  /**
   * Release the large payload a terminal snapshot holds, before it is evicted
   * or superseded. Mutates in place; the small identity fields must survive so
   * a stale async callback still fails its identity check cleanly.
   */
  dispose?: (snapshot: RunSnapshot<TDetail>) => void;
  /**
   * Reflect the settled lifecycle into the operation's own fields, once
   * `phase` and `error` are final. A detail that carries its own status — a
   * rendered progress object, say — would otherwise still read as running
   * after the store recorded a thrown failure.
   */
  onTerminal?: (snapshot: RunSnapshot<TDetail>) => void;
  /** Policy overrides; omitted fields take the shared defaults. */
  retention?: Omit<RunRetentionOptions, "now">;
}): RunStore<TDetail, TInput> {
  const defaults = normalizeRetention(config.retention, baseRetention);

  const state: StoreState<TDetail> = (() => {
    const existing = registry.get(config.kind) as StoreState<TDetail> | undefined;
    if (existing) return existing;
    const created: StoreState<TDetail> = { runs: new Map(), nextId: 1 };
    registry.set(config.kind, created as StoreState<unknown>);
    return created;
  })();

  // A dev hot reload can leave a store created by an older module version. The
  // old shape already has `runs` and `nextId`; newer fields are optional and
  // initialized lazily so existing in-flight work remains usable.
  if (!(state.runs instanceof Map)) state.runs = new Map();
  state.nextId = finitePositiveInteger(state.nextId, 1);
  state.nextAccessOrder = finitePositiveInteger(state.nextAccessOrder, 1);
  state.retention = normalizeRetention(state.retention, defaults);

  const retentionNow = (): number => {
    const now = state.retention?.now;
    if (typeof now !== "function") return Date.now();
    try {
      const value = now();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  const nowIso = (): string => new Date(retentionNow()).toISOString();

  const snapshotOf = (
    run: InternalRun<TDetail> | undefined,
  ): RunSnapshot<TDetail> | null => (run ? structuredClone(run.snapshot) : null);

  const nextAccessOrder = (): number => {
    const next = finiteNonNegative(state.nextAccessOrder, 0) + 1;
    state.nextAccessOrder = next;
    return next;
  };

  const touchAccess = (run: InternalRun<TDetail>): void => {
    run.lastAccessOrder = nextAccessOrder();
  };

  const isTerminal = (run: InternalRun<TDetail>): boolean =>
    isRunTerminal(run.snapshot.phase);

  const stopHeartbeat = (run: InternalRun<TDetail>): void => {
    if (run.heartbeat === undefined) return;
    clearInterval(run.heartbeat);
    run.heartbeat = undefined;
  };

  const disposeRun = (run: InternalRun<TDetail>): void => {
    stopHeartbeat(run);
    config.dispose?.(run.snapshot);
  };

  const markTerminal = (run: InternalRun<TDetail>, now = retentionNow()): void => {
    if (!isTerminal(run)) {
      run.terminalAt = undefined;
      return;
    }
    if (!Number.isFinite(run.terminalAt)) run.terminalAt = now;
    touchAccess(run);
  };

  const migrateRunMetadata = (run: InternalRun<TDetail>, now: number): void => {
    // A run left by a previous module version has no terminalAt/access
    // metadata. Keep it alive and infer a conservative terminal age from the
    // public timestamp rather than evicting it on a dev hot reload.
    if (!Number.isFinite(run.lastAccessOrder)) touchAccess(run);
    if (!isTerminal(run)) {
      run.terminalAt = undefined;
      return;
    }
    if (Number.isFinite(run.terminalAt)) return;
    const updatedAt = Date.parse(run.snapshot.updatedAt);
    run.terminalAt = Number.isFinite(updatedAt) ? updatedAt : now;
  };

  const prune = (now = retentionNow()): void => {
    // Re-normalize on every lazy pass so a hot-reloaded/partially-written
    // policy cannot turn an invalid value into an accidental no-op or mass
    // eviction.
    const retention = normalizeRetention(state.retention, defaults);
    state.retention = retention;
    const terminal: Array<[string, InternalRun<TDetail>]> = [];

    for (const [projectPath, run] of state.runs) {
      migrateRunMetadata(run, now);
      if (!isTerminal(run)) continue;
      terminal.push([projectPath, run]);
    }

    const evict = (projectPath: string, run: InternalRun<TDetail>): void => {
      // Identity-gate cleanup so a replacement run cannot lose its resources.
      if (state.runs.get(projectPath) !== run) return;
      disposeRun(run);
      state.runs.delete(projectPath);
    };

    for (const [projectPath, run] of terminal) {
      const age = now - run.terminalAt!;
      if (age >= retention.ttlMs && age >= retention.graceMs) {
        evict(projectPath, run);
      }
    }

    const remaining = terminal.filter(([projectPath]) => state.runs.has(projectPath));
    if (remaining.length <= retention.maxTerminalRuns) return;
    // Capacity cleanup is deliberately grace-aware: a burst of completions may
    // exceed the soft cap until each snapshot has had its minimum poll window.
    remaining
      .filter(([, run]) => now - run.terminalAt! >= retention.graceMs)
      .sort(([, left], [, right]) => {
        const order = (left.lastAccessOrder ?? 0) - (right.lastAccessOrder ?? 0);
        if (order !== 0) return order;
        return left.snapshot.id.localeCompare(right.snapshot.id);
      })
      .slice(0, Math.max(0, remaining.length - retention.maxTerminalRuns))
      .forEach(([projectPath, run]) => evict(projectPath, run));
  };

  const touchActivity = (run: InternalRun<TDetail>): void => {
    const now = nowIso();
    run.snapshot.lastActivityAt = now;
    run.snapshot.heartbeatAt = now;
    run.snapshot.updatedAt = now;
  };

  const execute = async (
    projectPath: string,
    run: InternalRun<TDetail>,
    input: TInput,
    work: (input: TInput, ctx: RunContext<TDetail>) => Promise<void>,
  ): Promise<void> => {
    const isCurrent = () =>
      state.runs.get(projectPath)?.snapshot.id === run.snapshot.id;
    const ctx: RunContext<TDetail> = {
      signal: run.controller.signal,
      isCurrent,
      update: (mutate) => {
        if (!isCurrent()) return;
        mutate(run.snapshot);
        touchActivity(run);
      },
      markError: (message) => {
        if (!isCurrent()) return;
        run.pendingError = message;
      },
    };
    try {
      await work(input, ctx);
      if (!isCurrent()) return;
      const cancelled = run.controller.signal.aborted;
      run.snapshot.phase = cancelled
        ? "cancelled"
        : run.pendingError
          ? "error"
          : "complete";
      if (run.snapshot.phase === "error") run.snapshot.error = run.pendingError;
      config.onTerminal?.(run.snapshot);
      touchActivity(run);
      markTerminal(run);
    } catch (error) {
      if (!isCurrent()) return;
      const cancelled = run.controller.signal.aborted;
      run.snapshot.phase = cancelled ? "cancelled" : "error";
      if (!cancelled) {
        run.snapshot.error =
          error instanceof Error ? error.message : String(error);
      }
      config.onTerminal?.(run.snapshot);
      touchActivity(run);
      markTerminal(run);
    } finally {
      if (isCurrent()) stopHeartbeat(run);
    }
  };

  return {
    start(input, deps = {}) {
      if (deps.now || deps.retention) {
        state.retention = normalizeRetention(
          {
            ...(state.retention ?? defaults),
            ...deps.retention,
            ...(deps.now ? { now: deps.now } : {}),
          },
          defaults,
        );
      }
      prune();
      const existing = state.runs.get(input.cwd);
      if (existing && isRunInFlight(existing.snapshot.phase)) {
        touchAccess(existing);
        return { ok: false, snapshot: snapshotOf(existing)! };
      }
      // A terminal run for the same project is superseded by a new start.
      // Dispose its timer and retained payload before replacing the Map entry;
      // otherwise a hot-reloaded terminal run could leak its interval forever.
      if (existing) {
        disposeRun(existing);
        state.runs.delete(input.cwd);
      }

      const now = nowIso();
      const nextId = finitePositiveInteger(state.nextId, 1);
      state.nextId = nextId + 1;
      const id = `${config.kind}-${retentionNow()}-${nextId}`;
      const controller = new AbortController();
      const snapshot = {
        id,
        projectPath: input.cwd,
        phase: "running" as RunPhase,
        agent: {
          id: input.agent.id,
          model: input.agent.model,
          effort: input.agent.effort,
        },
        startedAt: now,
        updatedAt: now,
        lastActivityAt: now,
        heartbeatAt: now,
        ...config.initialDetail(input),
      } as RunSnapshot<TDetail>;
      const heartbeat = setInterval(() => {
        const current = state.runs.get(input.cwd);
        if (current?.snapshot.id !== id || !isRunInFlight(current.snapshot.phase)) {
          return;
        }
        const heartbeatAt = nowIso();
        current.snapshot.heartbeatAt = heartbeatAt;
        current.snapshot.updatedAt = heartbeatAt;
      }, deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
      (heartbeat as unknown as { unref?: () => void }).unref?.();
      const run: InternalRun<TDetail> = {
        snapshot,
        controller,
        heartbeat,
        lastAccessOrder: nextAccessOrder(),
      };
      state.runs.set(input.cwd, run);
      void execute(input.cwd, run, input, deps.execute ?? config.execute);
      return { ok: true, snapshot: snapshotOf(run)! };
    },

    get(projectPath) {
      prune();
      const run = state.runs.get(projectPath);
      if (!run) return null;
      touchAccess(run);
      return snapshotOf(run);
    },

    cancel(projectPath) {
      prune();
      const run = state.runs.get(projectPath);
      if (!run) return null;
      touchAccess(run);
      if (run.snapshot.phase === "running") {
        run.snapshot.phase = "cancelling";
        run.controller.abort();
        touchActivity(run);
      }
      return snapshotOf(run);
    },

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
        if (!run.controller.signal.aborted) run.controller.abort();
        // An abort listener can synchronously install a replacement run. Do
        // not dispose or delete that replacement under the old run's identity.
        if (state.runs.get(projectPath) !== run) return;
        disposeRun(run);
        state.runs.delete(projectPath);
        return;
      }
      for (const [path, run] of state.runs) {
        if (!run.controller.signal.aborted) run.controller.abort();
        if (state.runs.get(path) !== run) continue;
        disposeRun(run);
      }
      state.runs.clear();
    },
  };
}
