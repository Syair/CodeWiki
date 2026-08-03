import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents";
import type { RefreshPagesOptions, RefreshPagesResult } from "./page-refresh";
import {
  cancelRefreshRun,
  clearRefreshRuns,
  getRefreshRun,
  startRefreshRun,
} from "./refresh-run";

const PROJECT = "/repo";
const agent: Agent = {
  id: "fake",
  version: "1",
  model: "model",
  effort: "medium",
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

afterEach(() => {
  clearRefreshRuns();
  vi.useRealTimers();
});

describe("server-owned refresh runs", () => {
  it("returns immediately and keeps a resumable snapshot while work continues", async () => {
    let finish!: (result: RefreshPagesResult) => void;
    const runner = vi.fn(
      () => new Promise<RefreshPagesResult>((resolve) => { finish = resolve; }),
    );

    const started = startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha", "beta"], agent },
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

    finish({
      pages: [{ slug: "alpha", result: { status: "updated", slug: "alpha", url: "/wiki/a", attempts: 1, editsApplied: 1 } }],
      metrics,
    });
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("complete"));
  });

  it("publishes live per-Page progress and final metrics", async () => {
    const runner = async (opts: RefreshPagesOptions): Promise<RefreshPagesResult> => {
      opts.onProgress?.({ slug: "alpha", status: "running" });
      expect(getRefreshRun(PROJECT)?.pages[0].status).toBe("running");
      const result = { status: "updated" as const, slug: "alpha", url: "/wiki/a", attempts: 1, editsApplied: 1 };
      opts.onProgress?.({ slug: "alpha", status: "done", result });
      return { pages: [{ slug: "alpha", result }], metrics };
    };

    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent },
      { runner },
    );
    await vi.waitFor(() => expect(getRefreshRun(PROJECT)?.phase).toBe("complete"));

    expect(getRefreshRun(PROJECT)).toMatchObject({
      pages: [{ slug: "alpha", status: "done", result: { status: "updated" } }],
      metrics,
    });
  });

  it("cancels through the server-owned controller rather than request disconnect", async () => {
    const runner = (opts: RefreshPagesOptions) =>
      new Promise<RefreshPagesResult>((resolve) => {
        opts.abortSignal?.addEventListener("abort", () => {
          resolve({ pages: [{ slug: "alpha", result: { status: "cancelled" } }], metrics });
        });
      });
    startRefreshRun(
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent },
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
      { cwd: PROJECT, wikiDir: "/wiki", slugs: ["alpha"], agent },
      { runner, heartbeatMs: 1_000 },
    );
    const before = getRefreshRun(PROJECT)!;
    vi.advanceTimersByTime(1_000);
    const after = getRefreshRun(PROJECT)!;

    expect(after.heartbeatAt).not.toBe(before.heartbeatAt);
    expect(after.lastActivityAt).toBe(before.lastActivityAt);
  });
});
