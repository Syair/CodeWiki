/**
 * Process-owned lifecycle for Drift dashboard Page-refresh batches.
 *
 * A browser request starts a run and returns immediately. The run then survives
 * navigation/reload, while clients read this small snapshot and poll it. Page
 * publication still goes through `refreshPages`; this module owns only
 * lifecycle, progress, heartbeat, and cancellation.
 */

import type { Agent } from "@/lib/agents";
import {
  refreshPages,
  type RefreshPageProgress,
  type RefreshPageResult,
  type RefreshPagesOptions,
  type RefreshRunMetrics,
} from "./page-refresh";

export type RefreshRunPhase =
  | "running"
  | "cancelling"
  | "complete"
  | "cancelled"
  | "error";

export type RefreshRunPage = {
  slug: string;
  status: "queued" | "running" | "done";
  result?: RefreshPageResult;
};

export type RefreshRunSnapshot = {
  id: string;
  projectPath: string;
  phase: RefreshRunPhase;
  pages: RefreshRunPage[];
  agent: { id: string; model: string | null; effort: string | null };
  startedAt: string;
  updatedAt: string;
  lastActivityAt: string;
  heartbeatAt: string;
  metrics?: RefreshRunMetrics;
  error?: string;
};

type InternalRun = {
  snapshot: RefreshRunSnapshot;
  controller: AbortController;
  /** Optional while a hot-reloaded/evicted run is being disposed. */
  heartbeat?: ReturnType<typeof setInterval>;
  /** Monotonic terminal-retention metadata; never exposed to clients. */
  terminalAt?: number;
  /** Optional so runs left by an older module version can be migrated. */
  lastAccessOrder?: number;
};

export type RefreshRunRetentionOptions = {
  /** Minimum time a terminal snapshot is pollable, regardless of capacity. */
  graceMs?: number;
  /** Maximum age of a terminal snapshot before lazy TTL cleanup. */
  ttlMs?: number;
  /** Soft cap for terminal snapshots; younger-than-grace runs may exceed it. */
  maxTerminalRuns?: number;
  /** Injectable wall clock, primarily for deterministic tests. */
  now?: () => number;
};

type RefreshRunRetention = {
  graceMs: number;
  ttlMs: number;
  maxTerminalRuns: number;
  now: () => number;
};

type RefreshRunStore = {
  runs: Map<string, InternalRun>;
  /** Optional for stores created by an older module version. */
  nextId?: number;
  nextAccessOrder?: number;
  retention?: RefreshRunRetention;
};

const globalStore = globalThis as unknown as {
  __codewikiRefreshRunStore?: RefreshRunStore;
};
const store: RefreshRunStore = (globalStore.__codewikiRefreshRunStore ??= {
  runs: new Map(),
  nextId: 1,
});

/**
 * Terminal refresh snapshots remain available for this grace period so a
 * client polling just after completion can render the final result. After the
 * grace period, lazy cleanup removes snapshots older than the TTL and then
 * applies LRU capacity cleanup. `getRefreshRun` returns `null` after eviction;
 * callers may start a new run normally.
 */
export const REFRESH_RUN_RETENTION_GRACE_MS = 5 * 60_000;
export const REFRESH_RUN_RETENTION_TTL_MS = 30 * 60_000;
export const REFRESH_RUN_MAX_TERMINAL_RUNS = 128;

const defaultRetention: RefreshRunRetention = {
  graceMs: REFRESH_RUN_RETENTION_GRACE_MS,
  ttlMs: REFRESH_RUN_RETENTION_TTL_MS,
  maxTerminalRuns: REFRESH_RUN_MAX_TERMINAL_RUNS,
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
  value: Partial<RefreshRunRetention> | undefined,
): RefreshRunRetention {
  return {
    graceMs: finiteNonNegative(value?.graceMs, defaultRetention.graceMs),
    ttlMs: finiteNonNegative(value?.ttlMs, defaultRetention.ttlMs),
    maxTerminalRuns: Math.floor(
      finiteNonNegative(value?.maxTerminalRuns, defaultRetention.maxTerminalRuns),
    ),
    now: typeof value?.now === "function" ? value.now : defaultRetention.now,
  };
}

// A dev hot reload can leave a store created by an older module version. The
// old shape already has `runs` and `nextId`; all newer fields are optional and
// are initialized lazily below so existing in-flight work remains usable.
if (!(store.runs instanceof Map)) store.runs = new Map();
store.nextId = finitePositiveInteger(store.nextId, 1);
store.nextAccessOrder = finitePositiveInteger(store.nextAccessOrder, 1);
store.retention = normalizeRetention(store.retention);

const DEFAULT_HEARTBEAT_MS = 5_000;

function retentionNow(): number {
  const now = store.retention?.now;
  if (typeof now !== "function") return Date.now();
  try {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  } catch {
    return Date.now();
  }
}

function nowIso(): string {
  return new Date(retentionNow()).toISOString();
}

function snapshotOf(run: InternalRun | undefined): RefreshRunSnapshot | null {
  return run ? structuredClone(run.snapshot) : null;
}

function isInFlight(phase: RefreshRunPhase): boolean {
  return phase === "running" || phase === "cancelling";
}

function nextAccessOrder(): number {
  const current = finiteNonNegative(store.nextAccessOrder, 0);
  const next = current + 1;
  store.nextAccessOrder = next;
  return next;
}

function isTerminalPhase(phase: RefreshRunPhase): boolean {
  return phase === "complete" || phase === "cancelled" || phase === "error";
}

function isTerminal(run: InternalRun): boolean {
  return isTerminalPhase(run.snapshot.phase);
}

function markTerminal(run: InternalRun, now = retentionNow()): void {
  if (!isTerminal(run)) {
    run.terminalAt = undefined;
    return;
  }
  if (!Number.isFinite(run.terminalAt)) run.terminalAt = now;
  touchAccess(run);
}

function touchAccess(run: InternalRun): void {
  run.lastAccessOrder = nextAccessOrder();
}

function migrateRunMetadata(run: InternalRun, now: number): void {
  // The previous InternalRun shape had no terminalAt/access metadata. Keep
  // those runs alive and infer a conservative terminal age from the public
  // timestamp rather than evicting them immediately on a dev hot reload.
  if (!Number.isFinite(run.lastAccessOrder)) touchAccess(run);
  if (!isTerminal(run)) {
    run.terminalAt = undefined;
    return;
  }
  if (Number.isFinite(run.terminalAt)) return;
  const updatedAt = Date.parse(run.snapshot.updatedAt);
  run.terminalAt = Number.isFinite(updatedAt) ? updatedAt : now;
}

/** Stop timers and drop retained page/output payloads before removing a run. */
function disposeRun(run: InternalRun): void {
  stopHeartbeat(run);
  // Preserve the small identity fields so a stale async callback can still
  // pass its identity check after clear/eviction, while releasing the large
  // page/result payload held by a terminal snapshot.
  run.snapshot.pages.length = 0;
  run.snapshot.metrics = undefined;
  run.snapshot.error = undefined;
}

function pruneRefreshRuns(now = retentionNow()): void {
  // Re-normalize on every lazy pass so a hot-reloaded/partially-written
  // policy cannot turn an invalid value into an accidental no-op or mass
  // eviction.
  const retention = normalizeRetention(store.retention);
  store.retention = retention;
  const terminal: Array<[string, InternalRun]> = [];

  for (const [projectPath, run] of store.runs) {
    migrateRunMetadata(run, now);
    if (!isTerminal(run)) continue;
    terminal.push([projectPath, run]);
  }

  const evict = (projectPath: string, run: InternalRun): void => {
    // Identity-gate cleanup so a replacement run cannot lose its resources.
    if (store.runs.get(projectPath) !== run) return;
    disposeRun(run);
    store.runs.delete(projectPath);
  };

  for (const [projectPath, run] of terminal) {
    const age = now - run.terminalAt!;
    if (age >= retention.ttlMs && age >= retention.graceMs) {
      evict(projectPath, run);
    }
  }

  const remaining = terminal.filter(([projectPath]) => store.runs.has(projectPath));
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
}

/** Override retention policy/clock for deterministic tests or an embedding host. */
export function configureRefreshRunRetention(
  options: RefreshRunRetentionOptions = {},
): void {
  const current = store.retention ?? defaultRetention;
  store.retention = normalizeRetention({
    ...current,
    ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.maxTerminalRuns === undefined
      ? {}
      : { maxTerminalRuns: options.maxTerminalRuns }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  pruneRefreshRuns();
}

/** Restore defaults after a test that configured the process-global store. */
export function resetRefreshRunRetention(): void {
  store.retention = { ...defaultRetention };
}

function stopHeartbeat(run: InternalRun): void {
  if (run.heartbeat === undefined) return;
  clearInterval(run.heartbeat);
  run.heartbeat = undefined;
}

function touchActivity(run: InternalRun): void {
  const now = nowIso();
  run.snapshot.lastActivityAt = now;
  run.snapshot.heartbeatAt = now;
  run.snapshot.updatedAt = now;
}

function applyProgress(run: InternalRun, progress: RefreshPageProgress): void {
  const page = run.snapshot.pages.find((candidate) => candidate.slug === progress.slug);
  if (!page) return;
  page.status = progress.status;
  if (progress.status === "done") page.result = progress.result;
  touchActivity(run);
}

async function executeRun(
  projectPath: string,
  run: InternalRun,
  input: StartRefreshRunInput,
  runner: typeof refreshPages,
): Promise<void> {
  try {
    const result = await runner({
      slugs: input.slugs,
      agent: input.agent,
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      abortSignal: run.controller.signal,
      onProgress: (progress) => {
        if (store.runs.get(projectPath)?.snapshot.id !== run.snapshot.id) return;
        applyProgress(run, progress);
      },
      onAgentChunk: () => {
        if (store.runs.get(projectPath)?.snapshot.id !== run.snapshot.id) return;
        touchActivity(run);
      },
    });
    if (store.runs.get(projectPath)?.snapshot.id !== run.snapshot.id) return;
    const resultsBySlug = new Map(
      result.pages.map((page) => [page.slug, page.result] as const),
    );
    for (const page of run.snapshot.pages) {
      page.status = "done";
      page.result = resultsBySlug.get(page.slug);
    }
    run.snapshot.metrics = result.metrics;
    run.snapshot.phase = run.controller.signal.aborted ? "cancelled" : "complete";
    touchActivity(run);
    markTerminal(run);
  } catch (error) {
    if (store.runs.get(projectPath)?.snapshot.id !== run.snapshot.id) return;
    const cancelled = run.controller.signal.aborted;
    run.snapshot.phase = cancelled ? "cancelled" : "error";
    if (!cancelled) {
      run.snapshot.error = error instanceof Error ? error.message : String(error);
    }
    for (const page of run.snapshot.pages) {
      if (page.status === "done") continue;
      page.status = "done";
      if (cancelled) page.result = { status: "cancelled" };
    }
    touchActivity(run);
    markTerminal(run);
  } finally {
    if (store.runs.get(projectPath)?.snapshot.id === run.snapshot.id) stopHeartbeat(run);
  }
}

export type StartRefreshRunInput = {
  cwd: string;
  wikiDir: string;
  slugs: readonly string[];
  agent: Agent;
};

export type StartRefreshRunResult =
  | { ok: true; snapshot: RefreshRunSnapshot }
  | { ok: false; snapshot: RefreshRunSnapshot };

export function startRefreshRun(
  input: StartRefreshRunInput,
  deps: {
    runner?: (opts: RefreshPagesOptions) => ReturnType<typeof refreshPages>;
    heartbeatMs?: number;
    now?: () => number;
    retention?: Omit<RefreshRunRetentionOptions, "now">;
  } = {},
): StartRefreshRunResult {
  if (deps.now || deps.retention) {
    configureRefreshRunRetention({ ...deps.retention, ...(deps.now ? { now: deps.now } : {}) });
  }
  pruneRefreshRuns();
  const existing = store.runs.get(input.cwd);
  if (existing && isInFlight(existing.snapshot.phase)) {
    touchAccess(existing);
    return { ok: false, snapshot: snapshotOf(existing)! };
  }

  // A terminal run for the same project is superseded by a new start. Dispose
  // its timer and retained page/output payload before replacing the Map entry;
  // otherwise a hot-reloaded terminal run could leak its interval forever.
  if (existing) {
    disposeRun(existing);
    store.runs.delete(input.cwd);
  }

  const slugs = [...new Set(input.slugs)];
  const now = nowIso();
  const nextId = finitePositiveInteger(store.nextId, 1);
  store.nextId = nextId + 1;
  const id = `refresh-${retentionNow()}-${nextId}`;
  const controller = new AbortController();
  const snapshot: RefreshRunSnapshot = {
    id,
    projectPath: input.cwd,
    phase: "running",
    pages: slugs.map((slug) => ({ slug, status: "queued" })),
    agent: {
      id: input.agent.id,
      model: input.agent.model,
      effort: input.agent.effort,
    },
    startedAt: now,
    updatedAt: now,
    lastActivityAt: now,
    heartbeatAt: now,
  };
  const heartbeat = setInterval(() => {
    const current = store.runs.get(input.cwd);
    if (current?.snapshot.id !== id || !isInFlight(current.snapshot.phase)) return;
    const heartbeatAt = nowIso();
    current.snapshot.heartbeatAt = heartbeatAt;
    current.snapshot.updatedAt = heartbeatAt;
  }, deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  (heartbeat as unknown as { unref?: () => void }).unref?.();
  const run: InternalRun = {
    snapshot,
    controller,
    heartbeat,
    lastAccessOrder: nextAccessOrder(),
  };
  store.runs.set(input.cwd, run);
  void executeRun(input.cwd, run, { ...input, slugs }, deps.runner ?? refreshPages);
  return { ok: true, snapshot: snapshotOf(run)! };
}

export function getRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  pruneRefreshRuns();
  const run = store.runs.get(projectPath);
  if (!run) return null;
  touchAccess(run);
  return snapshotOf(run);
}

export function cancelRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  pruneRefreshRuns();
  const run = store.runs.get(projectPath);
  if (!run) return null;
  touchAccess(run);
  if (run.snapshot.phase === "running") {
    run.snapshot.phase = "cancelling";
    run.controller.abort();
    touchActivity(run);
  }
  return snapshotOf(run);
}

/** Test-only cleanup for the process-global store. */
export function clearRefreshRuns(projectPath?: string): void {
  if (projectPath) {
    const run = store.runs.get(projectPath);
    if (!run) return;
    if (!run.controller.signal.aborted) run.controller.abort();
    // An abort listener can synchronously install a replacement run. Do not
    // dispose or delete that replacement under the old run's identity.
    if (store.runs.get(projectPath) !== run) return;
    disposeRun(run);
    store.runs.delete(projectPath);
    return;
  }
  for (const [projectPath, run] of store.runs) {
    if (!run.controller.signal.aborted) run.controller.abort();
    if (store.runs.get(projectPath) !== run) continue;
    disposeRun(run);
  }
  store.runs.clear();
}
