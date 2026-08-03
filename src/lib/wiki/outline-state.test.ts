import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getState,
  resetState,
  patchState,
  patchBatchPage,
  appendBatchStdout,
  transitionPhase,
  setError,
  newAbortController,
  getAbortController,
  clearAbortController,
  startPlanningProgress,
  updatePlanningProgress,
  heartbeatPlanningProgress,
  startPlanningHeartbeat,
  stopPlanningHeartbeat,
  type BatchPageState,
} from "./outline-state";

const P = "/tmp/outline-state-test";

const page = (id: string): BatchPageState => ({
  id,
  title: id,
  type: "flow",
  topic: id,
  status: "queued",
  stdout: "",
  attempts: 0,
});

describe("outline-state store", () => {
  beforeEach(() => resetState(P));
  afterEach(() => {
    stopPlanningHeartbeat(P);
    vi.useRealTimers();
  });

  it("lazily creates fresh idle state on first access", () => {
    const s = getState("/tmp/never-seen");
    expect(s.phase).toBe("idle");
    expect(s.batch).toEqual([]);
  });

  it("is a per-process singleton anchored on globalThis", () => {
    const store = (globalThis as unknown as { __codewikiOutlineStore?: unknown })
      .__codewikiOutlineStore;
    expect(store).toBeDefined();
    patchState(P, { surveyMarkdown: "hello" });
    // A second read returns the same mutated object, not a fresh copy.
    expect(getState(P).surveyMarkdown).toBe("hello");
  });

  it("patchBatchPage returns false for an unknown page id", () => {
    patchState(P, { batch: [page("a")] });
    expect(patchBatchPage(P, "nope", { status: "done" })).toBe(false);
    expect(patchBatchPage(P, "a", { status: "done" })).toBe(true);
    expect(getState(P).batch[0].status).toBe("done");
  });

  it("appendBatchStdout accumulates, never replaces", () => {
    patchState(P, { batch: [page("a")] });
    appendBatchStdout(P, "a", "one ");
    appendBatchStdout(P, "a", "two");
    expect(getState(P).batch[0].stdout).toBe("one two");
  });

  it("transitionPhase enforces the legality table", () => {
    // idle → surveying is legal; idle → summary is not.
    expect(transitionPhase(P, "summary")).toBe(false);
    expect(getState(P).phase).toBe("idle");
    expect(transitionPhase(P, "surveying")).toBe(true);
    expect(getState(P).phase).toBe("surveying");
  });

  it("setError is the universal escape hatch — it bypasses the transition table", () => {
    patchState(P, { phase: "batching" });
    setError(P, "kaboom");
    expect(getState(P).phase).toBe("error");
    expect(getState(P).errorMessage).toBe("kaboom");
  });

  it("newAbortController replaces and aborts the previous one", () => {
    const first = newAbortController(P);
    const second = newAbortController(P);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(getAbortController(P)).toBe(second);
    clearAbortController(P);
    expect(getAbortController(P)).toBeUndefined();
  });

  it("tracks semantic progress and keeps heartbeat separate from activity", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T00:00:00.000Z"));
    startPlanningProgress(P, "scouting", {
      completed: 1,
      total: 3,
      activeUnits: ["area:a"],
      candidateCount: 2,
    });
    const started = getState(P).progress!;
    const activityAt = started.lastActivityAt;
    vi.advanceTimersByTime(1_000);
    expect(heartbeatPlanningProgress(P)).toBe(true);
    expect(getState(P).progress?.lastActivityAt).toBe(activityAt);
    expect(getState(P).progress?.heartbeatAt).not.toBe(activityAt);

    vi.advanceTimersByTime(1_000);
    updatePlanningProgress(P, { completed: 2, activeUnits: ["area:b"] });
    expect(getState(P).progress).toMatchObject({
      stage: "scouting",
      completed: 2,
      total: 3,
      activeUnits: ["area:b"],
      candidateCount: 2,
    });
    expect(getState(P).progress?.lastActivityAt).toBe(getState(P).progress?.heartbeatAt);
  });

  it("unrefs and identity-gates heartbeat timers across a replacement run", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T00:00:00.000Z"));
    startPlanningProgress(P, "proposing");
    const stopOld = startPlanningHeartbeat(P, 1_000);
    vi.advanceTimersByTime(1_000);
    const oldHeartbeat = getState(P).progress?.heartbeatAt;

    newAbortController(P);
    startPlanningProgress(P, "saving");
    const stopNew = startPlanningHeartbeat(P, 1_000);
    stopOld(); // must not clear the replacement timer
    vi.advanceTimersByTime(1_000);
    expect(getState(P).progress?.stage).toBe("saving");
    expect(getState(P).progress?.heartbeatAt).not.toBe(oldHeartbeat);
    stopNew();
  });
});
