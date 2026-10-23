import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import type { RefreshPagesOptions, RefreshPagesResult } from "@/lib/wiki/page/page-refresh";
import type { RefreshRunSnapshot } from "./refresh-run";
import {
  cancelRefreshRun,
  clearRefreshRuns,
  configureRefreshRunRetention,
  getRefreshRun,
  resetRefreshRunRetention,
  startRefreshRun,
} from "./refresh-run";

const PROJECT = "/repo";
const agent: Agent = {
  id: "fake",
  version: "1",
  model: "model",
  effort: "medium",
  toolChannel: null,
  invoke: vi.fn(),
};

const metrics = {
  agentCalls: 1,
  inputTokens: 10,
  outputTokens: 5,
  elapsedMs: 100,
  avoidedFullRegenerations: 1,
  avoidedFullPageOutputTokens: 20,
  outcomes: { updated: 1 },
  fallbackReasons: {},
};

const anchor = { sha: "abc1234abcde", trunk: "main", ref: "origin/main" };

async function waitForPhase(projectPath: string, phase: RefreshRunSnapshot["phase"]): Promise<void> {
  await vi.waitFor(() => expect(getRefreshRun(projectPath)?.phase).toBe(phase));
}

type InternalRefreshStore = {
  runs: Map<
    string,
    {
      runId?: number;
      entry: { snapshot: RefreshRunSnapshot };
      terminalAt?: number;
      lastAccessOrder?: number;
    }
  >;
  nextRunId?: number;
  nextAccessOrder?: number;
  retention?: unknown;
};

/**
 * Retention and disposal are only observable from inside the store, so these
 * tests reach for it directly. Ownership lives in the shared `run-ownership`
 * registry (COD-201), keyed by operation.
 */
function internalStore(): InternalRefreshStore | undefined {
  return (
    globalThis as unknown as {
      __codewikiRunOwnership?: Map<string, InternalRefreshStore>;
    }
  ).__codewikiRunOwnership?.get("refresh");
}

afterEach(() => {
  clearRefreshRuns();
  resetRefreshRunRetention();
  vi.useRealTimers();
});

describe("server-owned refresh runs", () => {
  it("returns immediately and keeps a resumable snapshot while work continues", async () => {
    let finish!: (result: RefreshPagesResult) => void;
    const runner = vi.fn(
      () => new Promise<RefreshPagesResult>((resolve) => { finish = resolve; }),
    );

    const started = startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha", "beta"], agent, authority: "human" },
      { runner },
    );

    expect(started).toMatchObject({
      ok: true,
      snapshot: {
        phase: "running",
        pages: [
          { slug: "alpha", status: "queued" },
          { slug: "beta", status: "queued" },
        ],
      },
    });
    expect(getRefreshRun(PROJECT)?.phase).toBe("running");
    // The run hands its authority to the refresh as given (ADR-0059).
    expect(runner.mock.calls[0]).toEqual([expect.objectContaining({ authority: "human" })]);

    finish({
      pages: [{ slug: "alpha", result: { status: "updated", slug: "alpha", url: "/wiki/a", attempts: 1, editsApplied: 1, anchor } }],
      metrics,
      anchor,
    });
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("complete"));
  });

  it("publishes live per-Page progress and final metrics", async () => {
    const runner = async (opts: RefreshPagesOptions): Promise<RefreshPagesResult> => {
      opts.onProgress?.({ slug: "alpha", status: "running" });
      expect(getRefreshRun(PROJECT)?.pages[0].status).toBe("running");
      const result = { status: "updated" as const, slug: "alpha", url: "/wiki/a", attempts: 1, editsApplied: 1, anchor };
      opts.onProgress?.({ slug: "alpha", status: "done", result });
      return { pages: [{ slug: "alpha", result }], metrics, anchor };
    };

    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent, authority: "human" },
      { runner },
    );
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("complete"));

    expect(getRefreshRun(PROJECT)).toMatchObject({
      pages: [{ slug: "alpha", status: "done", result: { status: "updated" } }],
      metrics,
      // The run's anchor reaches the snapshot a PR body is written from.
      anchor,
    });
  });

  it("cancels through the server-owned controller rather than request disconnect", async () => {
    const runner = (opts: RefreshPagesOptions) =>
      new Promise<RefreshPagesResult>((resolve) => {
        opts.abortSignal?.addEventListener("abort", () => {
          resolve({ pages: [{ slug: "alpha", result: { status: "cancelled" } }], metrics, anchor });
        });
      });
    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent, authority: "human" },
      { runner },
    );

    expect(cancelRefreshRun(PROJECT)?.phase).toBe("cancelling");
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("cancelled"));
  });

  it("heartbeats without pretending meaningful activity occurred", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T00:00:00.000Z"));
    const runner = () => new Promise<RefreshPagesResult>(() => {});
    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent, authority: "human" },
      { runner, heartbeatMs: 1_000 },
    );
    const before = getRefreshRun(PROJECT)!;
    vi.advanceTimersByTime(1_000);
    const after = getRefreshRun(PROJECT)!;

    expect(after.heartbeatAt).not.toBe(before.heartbeatAt);
    expect(after.lastActivityAt).toBe(before.lastActivityAt);
  });

  it("keeps terminal snapshots pollable through grace, then evicts by TTL", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 500,
      maxTerminalRuns: 10,
    });
    const runner = async (): Promise<RefreshPagesResult> => ({
      pages: [{ slug: "alpha", result: { status: "cancelled" } }],
      metrics,
      anchor,
    });
    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent, authority: "human" },
      { runner },
    );
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("complete"));

    now = 499;
    expect(getRefreshRun(PROJECT)?.phase).toBe("complete");
    now = 500;
    expect(getRefreshRun(PROJECT)).toBeNull();
  });

  it("migrates terminal runs left in the global store by an older module shape", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 500,
      maxTerminalRuns: 10,
    });
    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: [], agent, authority: "human" },
      { runner: async () => ({ pages: [], metrics, anchor }) },
    );
    await waitForPhase(PROJECT, "complete");

    const globalRunStore = internalStore();
    const oldRun = globalRunStore?.runs.get(PROJECT);
    expect(oldRun).toBeDefined();
    if (oldRun) {
      delete oldRun.terminalAt;
      delete oldRun.lastAccessOrder;
    }
    if (globalRunStore) {
      delete globalRunStore.nextRunId;
      delete globalRunStore.nextAccessOrder;
      delete globalRunStore.retention;
    }

    configureRefreshRunRetention({ now: () => now, graceMs: 100, ttlMs: 500 });
    expect(getRefreshRun(PROJECT)?.phase).toBe("complete");
    now = 500;
    expect(getRefreshRun(PROJECT)).toBeNull();
  });

  it("retains cancelled and error terminals through the same grace window", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 1_000,
      maxTerminalRuns: 0,
    });
    const cancelledRunner = (opts: RefreshPagesOptions) =>
      new Promise<RefreshPagesResult>((resolve) => {
        opts.abortSignal?.addEventListener("abort", () => resolve({ pages: [], metrics, anchor }));
      });
    startRefreshRun(
      { cwd: "/cancelled", wikiDir: "/wiki", slugs: [], agent, authority: "human" },
      { runner: cancelledRunner },
    );
    cancelRefreshRun("/cancelled");
    await waitForPhase("/cancelled", "cancelled");

    startRefreshRun(
      { cwd: "/error", wikiDir: "/wiki", slugs: [], agent, authority: "human" },
      { runner: async () => { throw new Error("refresh failed"); } },
    );
    await waitForPhase("/error", "error");

    now = 99;
    expect(getRefreshRun("/cancelled")?.phase).toBe("cancelled");
    expect(getRefreshRun("/error")?.phase).toBe("error");
    now = 100;
    expect(getRefreshRun("/cancelled")).toBeNull();
    expect(getRefreshRun("/error")).toBeNull();
  });

  it("does not capacity-evict terminal runs before grace expires", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 1,
    });
    const done = async (projectPath: string) => {
      startRefreshRun(
        { cwd: projectPath, wikiDir: "/wiki", slugs: [], agent, authority: "human" },
        { runner: async () => ({ pages: [], metrics, anchor }) },
      );
      await waitForPhase(projectPath, "complete");
    };

    await done("/grace-a");
    await done("/grace-b");
    await done("/grace-c");
    expect(getRefreshRun("/grace-a")?.phase).toBe("complete");
    expect(getRefreshRun("/grace-b")?.phase).toBe("complete");
    expect(getRefreshRun("/grace-c")?.phase).toBe("complete");

    now = 100;
    const remaining = ["/grace-a", "/grace-b", "/grace-c"].filter(
      (projectPath) => getRefreshRun(projectPath) !== null,
    );
    expect(remaining).toHaveLength(1);
  });

  it("never TTL-evicts a cancelling run before its runner settles", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 10,
      ttlMs: 20,
      maxTerminalRuns: 0,
    });
    let release!: () => void;
    const runner = (opts: RefreshPagesOptions) =>
      new Promise<RefreshPagesResult>((resolve) => {
        release = () => resolve({ pages: [], metrics, anchor });
        opts.abortSignal?.addEventListener("abort", () => undefined);
      });
    startRefreshRun(
      { cwd: "/cancelling", wikiDir: "/wiki", slugs: [], agent, authority: "human" },
      { runner },
    );
    expect(cancelRefreshRun("/cancelling")?.phase).toBe("cancelling");
    now = 1_000;
    expect(getRefreshRun("/cancelling")?.phase).toBe("cancelling");
    release();
    await waitForPhase("/cancelling", "cancelled");
  });

  it("bounds retained page/result payloads after grace and disposes evicted runs", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 2,
    });
    const slugs = Array.from({ length: 8 }, (_, index) => `page-${index}`);
    const pages = slugs.map((slug) => ({
      slug,
      result: { status: "invalid" as const, errors: ["x".repeat(10_000)] },
    }));
    const done = async (projectPath: string) => {
      startRefreshRun(
        { cwd: projectPath, wikiDir: "/wiki", slugs, agent, authority: "human" },
        { runner: async () => ({ pages, metrics, anchor }) },
      );
      await waitForPhase(projectPath, "complete");
    };
    await done("/payload-0");
    await done("/payload-1");
    await done("/payload-2");

    const store = internalStore();
    const evicted = store?.runs.get("/payload-0");
    expect(evicted?.entry.snapshot.pages).toHaveLength(slugs.length);

    now = 100;
    expect(getRefreshRun("/payload-2")).not.toBeNull();
    expect(store?.runs.size).toBe(2);
    expect(evicted?.entry.snapshot.pages).toHaveLength(0);
    const retainedPages = [...(store?.runs.values() ?? [])].reduce(
      (count, run) => count + run.entry.snapshot.pages.length,
      0,
    );
    expect(retainedPages).toBeLessThanOrEqual(2 * slugs.length);
  });

  it("never evicts in-flight runs and bounds grace-expired terminal snapshots by LRU", async () => {
    let now = 0;
    configureRefreshRunRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 2,
    });
    let releaseActive!: () => void;
    const activeRunner = () =>
      new Promise<RefreshPagesResult>((resolve) => {
        releaseActive = () => resolve({ pages: [], metrics, anchor });
      });
    startRefreshRun(
      { cwd: "/active", wikiDir: "/wiki", slugs: [], agent, authority: "human" },
      { runner: activeRunner },
    );
    const done = async (projectPath: string) => {
      startRefreshRun(
        { cwd: projectPath, wikiDir: "/wiki", slugs: [], agent, authority: "human" },
        { runner: async () => ({ pages: [], metrics, anchor }) },
      );
      await vi.waitFor(() => expect(getRefreshRun(projectPath)?.phase).toBe("complete"));
    };
    await done("/old");
    now = 100;
    await done("/middle");
    // Touch /middle so /old is the least-recently-used terminal run.
    expect(getRefreshRun("/middle")?.phase).toBe("complete");
    now = 200;
    await done("/new");
    expect(getRefreshRun("/active")?.phase).toBe("running");
    expect(getRefreshRun("/old")).toBeNull();
    expect(getRefreshRun("/middle")?.phase).toBe("complete");
    expect(getRefreshRun("/new")?.phase).toBe("complete");
    releaseActive();
    await vi.waitFor(() => expect(getRefreshRun("/active")?.phase).toBe("complete"));
  });
});
