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
 * The mechanics behind those bullets — process-global storage, run identity,
 * AbortController lifecycle, heartbeat ownership, and terminal retention —
 * are not implemented here: they are `run-ownership`, shared with Planning
 * (COD-201). This Module is the *operation* layer above them: the snapshot
 * wire model, the start/get/cancel verbs, and the execute loop.
 *
 * What a consumer supplies: the operation-specific detail carried on the
 * snapshot, and the work itself.
 *
 * State is ephemeral by design, matching ADR-0011's decision for Planning
 * drafts: a server restart drops everything not already written to
 * `.codewiki/`.
 */

import type { Agent } from "@/lib/agents";
import {
  createRunOwnership,
  type OwnedRun,
  type RunRetentionOptions,
  type RunOwnershipSeed,
} from "./run-ownership";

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

export type { RunRetentionOptions };
export {
  DEFAULT_RETENTION_GRACE_MS,
  DEFAULT_RETENTION_TTL_MS,
  DEFAULT_MAX_TERMINAL_RUNS,
} from "./run-ownership";

const DEFAULT_HEARTBEAT_MS = 5_000;

/** What ownership holds for one project: the snapshot plus deferred failure. */
type RunEntry<TDetail> = {
  snapshot: RunSnapshot<TDetail>;
  /** Set by `markError`; decides the terminal phase on a clean return. */
  pendingError?: string;
};

type LegacyRun<TDetail> = {
  snapshot: RunSnapshot<TDetail>;
  controller: AbortController;
  heartbeat?: ReturnType<typeof setInterval>;
  terminalAt?: number;
  lastAccessOrder?: number;
  pendingError?: string;
};

type LegacyRunStore<TDetail> = {
  runs: Map<string, LegacyRun<TDetail>>;
  nextId?: number;
  nextAccessOrder?: number;
  retention?: RunRetentionOptions;
};

/** Adopt the per-operation global map used before COD-201. */
function adoptLegacyRunStore<TDetail>(
  kind: string,
): RunOwnershipSeed<RunEntry<TDetail>> | undefined {
  const legacyGlobal = globalThis as unknown as {
    __codewikiRunStores?: Map<string, LegacyRunStore<unknown>>;
  };
  const legacy = legacyGlobal.__codewikiRunStores?.get(kind) as
    | LegacyRunStore<TDetail>
    | undefined;
  if (!legacy || !(legacy.runs instanceof Map)) return undefined;

  let nextRunId =
    typeof legacy.nextId === "number" && Number.isSafeInteger(legacy.nextId)
      ? Math.max(1, legacy.nextId)
      : 1;
  const runs = new Map<string, OwnedRun<RunEntry<TDetail>>>();
  for (const [projectPath, run] of legacy.runs) {
    if (!run?.snapshot) continue;
    runs.set(projectPath, {
      runId: nextRunId++,
      entry: { snapshot: run.snapshot, pendingError: run.pendingError },
      controller:
        run.controller instanceof AbortController
          ? run.controller
          : new AbortController(),
      heartbeat: run.heartbeat,
      terminalAt: run.terminalAt,
      lastAccessOrder: run.lastAccessOrder,
    });
  }
  return {
    runs,
    nextRunId,
    nextAccessOrder: legacy.nextAccessOrder,
    retention: legacy.retention,
  };
}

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
  // Storage, identity, controllers, heartbeat timers, and retention are the
  // shared ownership Module (COD-201). `run-store` supplies only what is
  // operation-specific: what "resting" means for a run phase, how to date a
  // hot-reloaded terminal snapshot, and how to release its payload.
  const owner = createRunOwnership<RunEntry<TDetail>>({
    kind: config.kind,
    isTerminal: (entry) => isRunTerminal(entry.snapshot.phase),
    // A run left by a previous module version has no terminal metadata. Infer
    // a conservative age from the public timestamp rather than evicting it on
    // a dev hot reload.
    terminalAt: (entry, now) => {
      const updatedAt = Date.parse(entry.snapshot.updatedAt);
      return Number.isFinite(updatedAt) ? updatedAt : now;
    },
    dispose: config.dispose ? (entry) => config.dispose!(entry.snapshot) : undefined,
    retention: config.retention,
    adoptLegacy: () => adoptLegacyRunStore<TDetail>(config.kind),
  });

  const nowIso = (): string => owner.nowIso();

  const snapshotOf = (
    entry: RunEntry<TDetail> | undefined,
  ): RunSnapshot<TDetail> | null => (entry ? structuredClone(entry.snapshot) : null);

  const touchActivity = (entry: RunEntry<TDetail>): void => {
    const now = nowIso();
    entry.snapshot.lastActivityAt = now;
    entry.snapshot.heartbeatAt = now;
    entry.snapshot.updatedAt = now;
  };

  const execute = async (
    projectPath: string,
    runId: number,
    entry: RunEntry<TDetail>,
    signal: AbortSignal,
    input: TInput,
    work: (input: TInput, ctx: RunContext<TDetail>) => Promise<void>,
  ): Promise<void> => {
    const isCurrent = () => owner.isCurrent(projectPath, runId);
    const ctx: RunContext<TDetail> = {
      signal,
      isCurrent,
      update: (mutate) => {
        if (!isCurrent()) return;
        mutate(entry.snapshot);
        touchActivity(entry);
      },
      markError: (message) => {
        if (!isCurrent()) return;
        entry.pendingError = message;
      },
    };
    const settle = (phase: RunPhase, error?: string): void => {
      entry.snapshot.phase = phase;
      if (error !== undefined) entry.snapshot.error = error;
      config.onTerminal?.(entry.snapshot);
      touchActivity(entry);
      owner.refreshTerminal(projectPath);
    };
    try {
      await work(input, ctx);
      if (!isCurrent()) return;
      settle(
        signal.aborted ? "cancelled" : entry.pendingError ? "error" : "complete",
        signal.aborted ? undefined : entry.pendingError,
      );
    } catch (error) {
      if (!isCurrent()) return;
      settle(
        signal.aborted ? "cancelled" : "error",
        signal.aborted
          ? undefined
          : error instanceof Error
            ? error.message
            : String(error),
      );
    } finally {
      if (isCurrent()) owner.stopHeartbeat(projectPath);
    }
  };

  return {
    start(input, deps = {}) {
      if (deps.now || deps.retention) {
        owner.configureRetention({
          ...deps.retention,
          ...(deps.now ? { now: deps.now } : {}),
        } as RunRetentionOptions);
      }
      owner.prune();
      const existing = owner.peek(input.cwd);
      if (existing && isRunInFlight(existing.entry.snapshot.phase)) {
        return { ok: false, snapshot: snapshotOf(existing.entry)! };
      }

      const now = nowIso();
      const entry: RunEntry<TDetail> = {
        snapshot: {
          // Provisional: `install` mints the identity this id is built from.
          id: "",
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
        } as RunSnapshot<TDetail>,
      };
      // A terminal run for the same project is superseded by this start;
      // `install` disposes its payload, timer, and controller first.
      const run = owner.install(input.cwd, entry);
      entry.snapshot.id = `${config.kind}-${owner.now()}-${run.runId}`;
      owner.startHeartbeat(input.cwd, deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, () => {
        // Identity is the ownership Module's gate; phase is ours.
        if (!isRunInFlight(entry.snapshot.phase)) return;
        const heartbeatAt = nowIso();
        entry.snapshot.heartbeatAt = heartbeatAt;
        entry.snapshot.updatedAt = heartbeatAt;
      });
      void execute(
        input.cwd,
        run.runId,
        entry,
        run.controller.signal,
        input,
        deps.execute ?? config.execute,
      );
      return { ok: true, snapshot: snapshotOf(entry)! };
    },

    get(projectPath) {
      return snapshotOf(owner.get(projectPath)?.entry);
    },

    cancel(projectPath) {
      const run = owner.get(projectPath);
      if (!run) return null;
      if (run.entry.snapshot.phase === "running") {
        run.entry.snapshot.phase = "cancelling";
        run.controller.abort();
        touchActivity(run.entry);
      }
      return snapshotOf(run.entry);
    },

    configureRetention(options = {}) {
      owner.configureRetention(options);
    },

    resetRetention() {
      owner.resetRetention();
    },

    clear(projectPath) {
      owner.clear(projectPath);
    },
  };
}
