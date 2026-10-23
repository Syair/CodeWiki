/**
 * Process-owned lifecycle for Drift dashboard Page-refresh batches.
 *
 * A browser request starts a run and returns immediately. The run then survives
 * navigation/reload, while clients read this small snapshot and poll it. Page
 * publication still goes through `refreshPages`; this module owns only the
 * batch's own shape — the per-Page rows and the run metrics.
 *
 * Lifecycle, heartbeat, cancellation, identity gating and retention come from
 * `run-store`, shared with generation (`gen-run`) and Categorization
 * (`categorize-run-store`).
 */

import type { Agent } from "@/lib/agents/agent";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import {
  refreshPages,
  type RefreshPageResult,
  type RefreshPagesOptions,
  type RefreshRunMetrics,
  type RunAnchor,
} from "@/lib/wiki/page/page-refresh";
import {
  createRunStore,
  type RunContext,
  type RunPhase,
  type RunRetentionOptions,
  type RunSnapshot,
  DEFAULT_MAX_TERMINAL_RUNS,
  DEFAULT_RETENTION_GRACE_MS,
  DEFAULT_RETENTION_TTL_MS,
} from "@/lib/wiki/runtime/run-store";

export type RefreshRunPhase = RunPhase;

export type RefreshRunPage = {
  slug: string;
  status: "queued" | "running" | "done";
  result?: RefreshPageResult;
};

type RefreshRunDetail = {
  pages: RefreshRunPage[];
  metrics?: RefreshRunMetrics;
  /**
   * The Run anchor every published Page carries, once the run has finished;
   * null when it was refused before any Page was attempted.
   */
  anchor?: RunAnchor | null;
};

export type RefreshRunSnapshot = RunSnapshot<RefreshRunDetail>;

export type RefreshRunRetentionOptions = RunRetentionOptions;

/**
 * Terminal refresh snapshots remain available for this grace period so a
 * client polling just after completion can render the final result. After the
 * grace period, lazy cleanup removes snapshots older than the TTL and then
 * applies LRU capacity cleanup. `getRefreshRun` returns `null` after eviction;
 * callers may start a new run normally.
 *
 * These now alias the shared policy — the values were already identical, and
 * one policy across every process-owned run is the point of the extraction.
 */
export const REFRESH_RUN_RETENTION_GRACE_MS = DEFAULT_RETENTION_GRACE_MS;
export const REFRESH_RUN_RETENTION_TTL_MS = DEFAULT_RETENTION_TTL_MS;
export const REFRESH_RUN_MAX_TERMINAL_RUNS = DEFAULT_MAX_TERMINAL_RUNS;

export type StartRefreshRunInput = {
  cwd: string;
  wikiDir: string;
  slugs: readonly string[];
  agent: Agent;
  /** Who the run acts for (ADR-0059); every Page it publishes carries it. */
  authority: CallerAuthority;
};

export type StartRefreshRunResult =
  | { ok: true; snapshot: RefreshRunSnapshot }
  | { ok: false; snapshot: RefreshRunSnapshot };

type RefreshRunner = (opts: RefreshPagesOptions) => ReturnType<typeof refreshPages>;

function executeWith(runner: RefreshRunner) {
  return async (
    input: StartRefreshRunInput,
    ctx: RunContext<RefreshRunDetail>,
  ): Promise<void> => {
    const result = await runner({
      slugs: input.slugs,
      agent: input.agent,
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      abortSignal: ctx.signal,
      onProgress: (progress) => {
        ctx.update((snapshot) => {
          const page = snapshot.pages.find(
            (candidate) => candidate.slug === progress.slug,
          );
          if (!page) return;
          page.status = progress.status;
          if (progress.status === "done") page.result = progress.result;
        });
      },
      // Chunks carry no state, only the fact that the agent is alive.
      onAgentChunk: () => ctx.update(() => {}),
    });
    ctx.update((snapshot) => {
      const resultsBySlug = new Map(
        result.pages.map((page) => [page.slug, page.result] as const),
      );
      for (const page of snapshot.pages) {
        page.status = "done";
        page.result = resultsBySlug.get(page.slug);
      }
      snapshot.metrics = result.metrics;
      snapshot.anchor = result.anchor;
    });
  };
}

const store = createRunStore<RefreshRunDetail, StartRefreshRunInput>({
  kind: "refresh",
  initialDetail: (input) => ({
    pages: [...new Set(input.slugs)].map((slug) => ({
      slug,
      status: "queued" as const,
    })),
  }),
  execute: executeWith(refreshPages),
  onTerminal: (snapshot) => {
    // A run that ended early leaves rows mid-flight; settle them so a client
    // never renders a "running" Page under a terminal run.
    if (snapshot.phase === "complete") return;
    const cancelled = snapshot.phase === "cancelled";
    for (const page of snapshot.pages) {
      if (page.status === "done") continue;
      page.status = "done";
      if (cancelled) page.result = { status: "cancelled" };
    }
  },
  dispose: (snapshot) => {
    snapshot.pages.length = 0;
    snapshot.metrics = undefined;
    snapshot.anchor = undefined;
    snapshot.error = undefined;
  },
});

export function startRefreshRun(
  input: StartRefreshRunInput,
  deps: {
    runner?: RefreshRunner;
    heartbeatMs?: number;
    now?: () => number;
    retention?: Omit<RefreshRunRetentionOptions, "now">;
  } = {},
): StartRefreshRunResult {
  return store.start(
    { ...input, slugs: [...new Set(input.slugs)] },
    {
      heartbeatMs: deps.heartbeatMs,
      now: deps.now,
      retention: deps.retention,
      ...(deps.runner ? { execute: executeWith(deps.runner) } : {}),
    },
  );
}

export function getRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  return store.get(projectPath);
}

export function cancelRefreshRun(projectPath: string): RefreshRunSnapshot | null {
  return store.cancel(projectPath);
}

/** Override retention policy/clock for deterministic tests or an embedding host. */
export function configureRefreshRunRetention(
  options: RefreshRunRetentionOptions = {},
): void {
  store.configureRetention(options);
}

/** Restore defaults after a test that configured the process-global store. */
export function resetRefreshRunRetention(): void {
  store.resetRetention();
}

/** Test-only cleanup for the process-global store. */
export function clearRefreshRuns(projectPath?: string): void {
  store.clear(projectPath);
}
