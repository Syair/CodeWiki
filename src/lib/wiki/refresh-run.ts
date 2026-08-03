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
  heartbeat: ReturnType<typeof setInterval>;
};

type RefreshRunStore = {
  runs: Map<string, InternalRun>;
  nextId: number;
};

const globalStore = globalThis as unknown as {
  __codewikiRefreshRunStore?: RefreshRunStore;
};
const store: RefreshRunStore = (globalStore.__codewikiRefreshRunStore ??= {
  runs: new Map(),
  nextId: 1,
});

const DEFAULT_HEARTBEAT_MS = 5_000;

function nowIso(): string {
  return new Date().toISOString();
}

function snapshotOf(run: InternalRun | undefined): RefreshRunSnapshot | null {
  return run ? structuredClone(run.snapshot) : null;
}

function isInFlight(phase: RefreshRunPhase): boolean {
  return phase === "running" || phase === "cancelling";
}

function stopHeartbeat(run: InternalRun): void {
  clearInterval(run.heartbeat);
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
  } = {},
): StartRefreshRunResult {
  const existing = store.runs.get(input.cwd);
  if (existing && isInFlight(existing.snapshot.phase)) {
    return { ok: false, snapshot: snapshotOf(existing)! };
  }

  const slugs = [...new Set(input.slugs)];
  const now = nowIso();
  const id = `refresh-${Date.now()}-${store.nextId++}`;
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
  const run: InternalRun = { snapshot, controller, heartbeat };
  store.runs.set(input.cwd, run);
  void executeRun(input.cwd, run, { ...input, slugs }, deps.runner ?? refreshPages);
  return { ok: true, snapshot: snapshotOf(run)! };
}

export function getRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  return snapshotOf(store.runs.get(projectPath));
}

export function cancelRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  const run = store.runs.get(projectPath);
  if (!run) return null;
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
    if (run) stopHeartbeat(run);
    store.runs.delete(projectPath);
    return;
  }
  for (const run of store.runs.values()) stopHeartbeat(run);
  store.runs.clear();
}
