import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  applyPlanningThroughputEvent,
  inferPlanningRunStatus,
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "./planning-throughput-service";
import { emptyPlanningThroughput } from "./planning-throughput";
import { readPlanningRunHistory } from "./planning-throughput-history";
import * as historyStore from "./planning-throughput-history";
import { scratchDir } from "@/test/scratch-dir";
import {
  cancelledBatchPage,
  getState,
  patchState,
  resetState,
  setCancelled,
  setError,
  type BatchPageState,
} from "./outline-state";

const failedPage = (slug: string, error: string): BatchPageState => ({
  id: slug.toUpperCase(),
  slug,
  title: slug.toUpperCase(),
  type: "module",
  topic: `Document ${slug}`,
  status: "failed",
  error,
  attempts: 1,
  stdout: "",
});

const cancelledPage = (slug: string): BatchPageState => ({
  ...failedPage(slug, ""),
  ...cancelledBatchPage(),
});

let cwd: string;
let wikiDir: string;

beforeEach(async () => {
  cwd = await scratchDir("planning-throughput-service-");
  wikiDir = join(cwd, ".codewiki");
  resetState(cwd);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

describe("throughput events", () => {
  it("maps every named event onto the counter it measures", () => {
    const throughput = emptyPlanningThroughput("2026-08-20T00:00:00.000Z");

    applyPlanningThroughputEvent(throughput, { kind: "scout-cache", result: "hit" });
    applyPlanningThroughputEvent(throughput, { kind: "scout-cache", result: "miss" });
    applyPlanningThroughputEvent(throughput, { kind: "validation-retry" });
    applyPlanningThroughputEvent(throughput, { kind: "approved-pages", count: 4 });
    applyPlanningThroughputEvent(throughput, { kind: "grouped-generation", pages: 3 });
    applyPlanningThroughputEvent(throughput, { kind: "coverage-recompute", durationMs: 250 });
    applyPlanningThroughputEvent(throughput, {
      kind: "speculation",
      agentCalls: 2,
      cacheHits: 1,
      discarded: 1,
      hiddenMs: 900,
    });

    expect(throughput).toMatchObject({
      scoutCacheHits: 1,
      scoutCacheMisses: 1,
      validationRetries: 1,
      approvedPages: 4,
      groupedGenerationCalls: 1,
      groupedPages: 3,
      speculativeAgentCalls: 2,
      speculativeCacheHits: 1,
      speculativeDiscarded: 1,
      hiddenPlanningMs: 900,
    });
    expect(throughput.phaseDurationsMs.coverage).toBe(250);
  });

  it("accumulates repeated events in report order and freshens the run", () => {
    const before = getState(cwd).updatedAt;

    recordPlanningThroughput(cwd, { kind: "grouped-generation", pages: 2 });
    recordPlanningThroughput(cwd, { kind: "grouped-generation", pages: 5 });
    recordPlanningThroughput(cwd, { kind: "approved-pages", count: 1 });
    recordPlanningThroughput(cwd, { kind: "approved-pages", count: 9 });

    const { throughput, updatedAt } = getState(cwd);
    // Counts accumulate; a level like `approvedPages` is last-writer.
    expect(throughput.groupedGenerationCalls).toBe(2);
    expect(throughput.groupedPages).toBe(7);
    expect(throughput.approvedPages).toBe(9);
    expect(updatedAt >= before).toBe(true);
  });

  it("pulls a preparation measurement back into the run's own start", () => {
    const started = getState(cwd).throughput.startedAt;

    recordPlanningThroughput(cwd, { kind: "preparation", durationMs: 5_000 });

    const { throughput } = getState(cwd);
    expect(throughput.phaseDurationsMs.preparing).toBe(5_000);
    expect(Date.parse(throughput.startedAt)).toBe(Date.parse(started) - 5_000);
  });
});

describe("terminal status inference", () => {
  it("reads an explicit cancellation as cancelled, not as a failure", () => {
    setCancelled(cwd);
    expect(inferPlanningRunStatus(cwd)).toBe("cancelled");
  });

  it("does not read an error worded like a cancel as one", () => {
    setError(cwd, "Cancelled");
    expect(inferPlanningRunStatus(cwd)).toBe("failed");
  });

  it("reads any other error phase as failed", () => {
    setError(cwd, "Agent exited with code 1");
    expect(inferPlanningRunStatus(cwd)).toBe("failed");
  });

  it("reads a wholly user-cancelled batch as cancelled", () => {
    patchState(cwd, {
      batch: [
        cancelledPage("a"),
        cancelledPage("b"),
      ],
    });
    expect(inferPlanningRunStatus(cwd)).toBe("cancelled");
  });

  it("keeps a batch with one genuine failure a completed run", () => {
    patchState(cwd, {
      batch: [
        cancelledPage("a"),
        failedPage("b", "Validation failed"),
      ],
    });
    expect(inferPlanningRunStatus(cwd)).toBe("completed");
  });

  it("defaults an untroubled run to completed", () => {
    expect(inferPlanningRunStatus(cwd)).toBe("completed");
  });
});

describe("persistence", () => {
  it("writes the summary where a restart reads it back", async () => {
    recordPlanningThroughput(cwd, { kind: "approved-pages", count: 3 });

    const summary = await persistPlanningThroughput({
      projectPath: cwd,
      wikiDir,
      context: "test",
    });

    const history = await readPlanningRunHistory(wikiDir);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ runId: summary.runId, status: "completed" });
    expect(getState(cwd).throughputSummary).toMatchObject({ runId: summary.runId });
  });

  it("stamps the project's previous runs on the state for the Summary to show", async () => {
    // Three runs in the same wiki, each closing out under its own identity.
    patchState(cwd, { runAgent: { id: "claude", model: "opus", effort: null } });
    const first = await persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "test" });
    resetState(cwd);
    const second = await persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "test" });
    resetState(cwd);
    const third = await persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "test" });

    // The run that just closed is the headline summary, so the list beside it
    // holds only the earlier ones.
    expect(getState(cwd).runHistory?.map((run) => run.runId)).toEqual([
      second.runId,
      first.runId,
    ]);
    expect(third.agent).toBeUndefined(); // reset cleared the run's Agent
    expect(getState(cwd).runHistory?.[1].agent).toEqual({
      id: "claude",
      model: "opus",
      effort: null,
    });
  });

  it("persists a completed run without projecting its history into a replacement run", async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const write = historyStore.upsertPlanningRunHistory;
    vi.spyOn(historyStore, "upsertPlanningRunHistory").mockImplementation(async (...args) => {
      await paused;
      return write(...args);
    });
    const pending = persistPlanningThroughput({ projectPath: cwd, wikiDir, context: "test" });
    resetState(cwd);
    const replacement = structuredClone(getState(cwd));
    release();
    const summary = await pending;
    expect((await readPlanningRunHistory(wikiDir))[0].runId).toBe(summary.runId);
    expect(getState(cwd)).toEqual(replacement);
  });

  it("honors an explicitly named status over the inferred one", async () => {
    const summary = await persistPlanningThroughput({
      projectPath: cwd,
      wikiDir,
      status: "cancelled",
      context: "test",
    });

    expect(summary.status).toBe("cancelled");
    expect((await readPlanningRunHistory(wikiDir))[0].status).toBe("cancelled");
  });

  it("logs and keeps going when history cannot be written", async () => {
    // History is a derived record of runs the user already watched finish, so a
    // write failure must not fail the planning operation that reported it.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // A file where the history directory belongs makes the write fail.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(wikiDir, "not a directory", "utf8");

    const summary = await persistPlanningThroughput({
      projectPath: cwd,
      wikiDir,
      context: "unit-test",
    });

    expect(summary.status).toBe("completed");
    expect(getState(cwd).throughputSummary).toMatchObject({ runId: summary.runId });
    // Logged under the caller's context, whatever the wording.
    expect(logged).toHaveBeenCalled();
    expect(String(logged.mock.calls[0][0])).toContain("unit-test");
  });
});
