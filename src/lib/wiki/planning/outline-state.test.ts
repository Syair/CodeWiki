import { processGlobal } from "@/lib/util/process-global";
import { STDOUT_TRUNCATION_MARKER } from "@/lib/runs/bounded-stdout";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getState,
  capturePlanningRun,
  resetState,
  clearOutlineStates,
  configureOutlineStateRetention,
  resetOutlineStateRetention,
  patchState,
  patchBatchPage,
  cancelledBatchPage,
  appendBatchStdout,
  appendOutlineStdout,
  appendCategoryStdout,
  appendSurveyMarkdown,
  publicSnapshot,
  BATCH_STDOUT_PAGE_BYTES,
  BATCH_STDOUT_RUN_BYTES,
  OUTLINE_STDOUT_BYTES,
  CATEGORY_STDOUT_BYTES,
  SURVEY_MARKDOWN_BYTES,
  transitionPhase,
  setError,
  newAbortController,
  reviveAbortController,
  getAbortController,
  startPlanningProgress,
  updatePlanningProgress,
  heartbeatPlanningProgress,
  startPlanningHeartbeat,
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
    clearOutlineStates();
    resetOutlineStateRetention();
    vi.useRealTimers();
  });

  it("lazily creates fresh idle state on first access", () => {
    const s = getState("/tmp/never-seen");
    expect(s.phase).toBe("idle");
    expect(s.batch).toEqual([]);
  });

  it("drops captured writes after expiry or cleanup without creating another run", () => {
    let now = 1000;
    configureOutlineStateRetention({ now: () => now, graceMs: 0, ttlMs: 100 });
    resetState(P);
    const expired = capturePlanningRun(P);
    now += 101;
    expired.patch({ surveyMarkdown: "late" });
    expect(getAbortController(P)).toBeUndefined();
    expect(expired.isCurrent()).toBe(false);

    resetState(P);
    const cleared = capturePlanningRun(P);
    clearOutlineStates(P);
    cleared.fail("late failure");
    expect(getAbortController(P)).toBeUndefined();
    expect(cleared.isCurrent()).toBe(false);
  });

  it("keeps captured ownership through retry re-tokening but drops it on replacement", () => {
    const run = capturePlanningRun(P);
    getAbortController(P)!.abort();
    reviveAbortController(P);
    run.patch({ surveyMarkdown: "same run" });
    expect(getState(P).surveyMarkdown).toBe("same run");
    newAbortController(P);
    run.patch({ surveyMarkdown: "old run" });
    expect(getState(P).surveyMarkdown).toBe("same run");
  });

  it("is a per-process singleton that outlives a module reload", async () => {
    patchState(P, { surveyMarkdown: "hello" });
    // A dev-server hot reload evaluates the module afresh; the run it was
    // tracking must still be there for the next poll.
    vi.resetModules();
    const reloaded = await import("./outline-state");
    expect(reloaded.getState(P).surveyMarkdown).toBe("hello");
  });

  it("patchBatchPage returns false for an unknown page id", () => {
    patchState(P, { batch: [page("a")] });
    expect(patchBatchPage(P, "nope", { status: "done" })).toBe(false);
    expect(patchBatchPage(P, "a", { status: "done" })).toBe(true);
    expect(getState(P).batch[0].status).toBe("done");
  });

  it("keeps a cancelled mark only as long as the status it was written with", () => {
    patchState(P, { batch: [page("a")] });
    patchBatchPage(P, "a", cancelledBatchPage());
    patchBatchPage(P, "a", { stdout: "late chunk" });
    expect(getState(P).batch[0].cancelled).toBe(true);
    // A retry restarts the row: it must not stay marked as the user's cancel.
    patchBatchPage(P, "a", { status: "running" });
    expect(getState(P).batch[0].cancelled).toBeUndefined();
  });

  it("appendBatchStdout accumulates, never replaces", () => {
    patchState(P, { batch: [page("a")] });
    appendBatchStdout(P, "a", "one ");
    appendBatchStdout(P, "a", "two");
    expect(getState(P).batch[0].stdout).toBe("one two");
  });

  it("retains a bounded per-Page tail with one explicit truncation marker", () => {
    patchState(P, { batch: [page("a")] });
    appendBatchStdout(P, "a", `old:${"x".repeat(BATCH_STDOUT_PAGE_BYTES)}`);
    appendBatchStdout(P, "a", "\nLATEST-DIAGNOSTIC");

    const stdout = getState(P).batch[0].stdout;
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(
      BATCH_STDOUT_PAGE_BYTES,
    );
    expect(stdout.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(stdout.endsWith("LATEST-DIAGNOSTIC")).toBe(true);
    expect(stdout.split(STDOUT_TRUNCATION_MARKER)).toHaveLength(2);
    expect(stdout).not.toContain("old:");
  });

  it("bounds the whole run even when grouped output is copied to 200 Pages", () => {
    const pages = Array.from({ length: 200 }, (_, index) => page(`p-${index}`));
    patchState(P, { batch: pages });
    const groupedChunk = `grouped:${"x".repeat(40 * 1024)}:latest`;
    for (const candidate of pages) {
      appendBatchStdout(P, candidate.id, groupedChunk);
    }

    const snapshot = publicSnapshot(P);
    const retainedBytes = snapshot.batch.reduce(
      (total, candidate) =>
        total + Buffer.byteLength(candidate.stdout, "utf8"),
      0,
    );
    expect(retainedBytes).toBeLessThanOrEqual(BATCH_STDOUT_RUN_BYTES);
    expect(
      snapshot.batch.every(
        (candidate) =>
          Buffer.byteLength(candidate.stdout, "utf8") <=
          BATCH_STDOUT_PAGE_BYTES,
      ),
    ).toBe(true);
    expect(snapshot.batch.every((candidate) => candidate.stdout.endsWith(":latest"))).toBe(
      true,
    );
    // The polling response remains sub-megabyte instead of echoing the
    // 200 × 40 KiB grouped stream (~8 MiB for this fixture).
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThan(
      512 * 1024,
    );
  });

  it("truncates on UTF-8 boundaries and keeps the newest Unicode output", () => {
    patchState(P, { batch: [page("unicode")] });
    appendBatchStdout(P, "unicode", "🙂".repeat(BATCH_STDOUT_PAGE_BYTES));
    appendBatchStdout(P, "unicode", "最终诊断");

    const stdout = getState(P).batch[0].stdout;
    expect(stdout).not.toContain("�");
    expect(stdout.endsWith("最终诊断")).toBe(true);
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(
      BATCH_STDOUT_PAGE_BYTES,
    );
  });

  it("bounds the shared outline stream exposed through polling", () => {
    appendOutlineStdout(P, "old:" + "z".repeat(OUTLINE_STDOUT_BYTES));
    appendOutlineStdout(P, "\nLATEST-OUTLINE");

    const stdout = publicSnapshot(P).outlineStdout;
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(
      OUTLINE_STDOUT_BYTES,
    );
    expect(stdout.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(stdout.endsWith("LATEST-OUTLINE")).toBe(true);
  });
  it("bounds Category Agent output exposed through polling", () => {
    appendCategoryStdout(P, "old:" + "z".repeat(CATEGORY_STDOUT_BYTES));
    appendCategoryStdout(P, "\nLATEST-CATEGORY");

    const stdout = publicSnapshot(P).categoryStdout;
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(
      CATEGORY_STDOUT_BYTES,
    );
    expect(stdout.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(stdout.endsWith("LATEST-CATEGORY")).toBe(true);
  });


  it("bounds Survey markdown with the same deterministic UTF-8 tail", () => {
    appendSurveyMarkdown(P, `old:${"🙂".repeat(SURVEY_MARKDOWN_BYTES)}`);
    appendSurveyMarkdown(P, "\nLATEST-SURVEY");

    const survey = publicSnapshot(P).surveyMarkdown;
    expect(Buffer.byteLength(survey, "utf8")).toBeLessThanOrEqual(
      SURVEY_MARKDOWN_BYTES,
    );
    expect(survey.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(survey.endsWith("LATEST-SURVEY")).toBe(true);
    expect(survey).not.toContain("�");
  });

  it("caps a complete Survey patch, including a chunk larger than the bound", () => {
    patchState(P, { surveyMarkdown: "x".repeat(SURVEY_MARKDOWN_BYTES * 2) });
    const survey = getState(P).surveyMarkdown;
    expect(Buffer.byteLength(survey, "utf8")).toBeLessThanOrEqual(
      SURVEY_MARKDOWN_BYTES,
    );
    expect(survey.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(survey.endsWith("x".repeat(64))).toBe(true);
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

  it("setError records the phase that failed, since it overwrites `phase`", () => {
    patchState(P, { phase: "categorizing" });
    setError(P, "kaboom");
    expect(getState(P).errorPhase).toBe("categorizing");
  });

  it("a second setError keeps the phase the first one named", () => {
    patchState(P, { phase: "outlining" });
    setError(P, "first");
    setError(P, "second");
    expect(getState(P).errorPhase).toBe("outlining");
    expect(getState(P).errorMessage).toBe("second");
  });

  it("newAbortController replaces and aborts the previous one", () => {
    const first = newAbortController(P);
    const second = newAbortController(P);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(getAbortController(P)).toBe(second);
    // Each replacement is a new run, so identity moves with the token.
    expect(getState(P).runId).toBeGreaterThan(0);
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

  it("keeps terminal snapshots visible through grace, then recreates idle state", () => {
    clearOutlineStates();
    let now = 0;
    configureOutlineStateRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 500,
      maxTerminalRuns: 10,
    });
    resetState(P);
    patchState(P, { surveyMarkdown: "finished survey" });
    setError(P, "finished");
    const terminalRunId = getState(P).runId;

    now = 499;
    expect(publicSnapshot(P)).toMatchObject({
      phase: "error",
      errorMessage: "finished",
      surveyMarkdown: "finished survey",
    });
    expect(getState(P).runId).toBe(terminalRunId);

    now = 500;
    const recreated = publicSnapshot(P);
    expect(recreated).toMatchObject({
      phase: "idle",
      surveyMarkdown: "",
      outlineStdout: "",
      batch: [],
    });
    expect(getState(P).runId).not.toBe(terminalRunId);
  });

  // Review is a human-wait state, not a resting one: retention must never age
  // out a draft while someone is reviewing it, however long they take.
  it("never evicts a run resting in review", () => {
    clearOutlineStates();
    let now = 0;
    configureOutlineStateRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 500,
      maxTerminalRuns: 0,
    });
    newAbortController(P);
    transitionPhase(P, "surveying");
    transitionPhase(P, "outlining");
    patchState(P, {
      draftPages: [
        {
          id: "keep-me",
          origin: "agent",
          title: "Keep me",
          type: "flow",
          purpose: "p",
          topic: "t",
          candidate_references: [],
        },
      ],
    });
    transitionPhase(P, "review");
    const reviewRunId = getState(P).runId;

    now = 10_000;
    const snapshot = publicSnapshot(P);
    expect(snapshot.phase).toBe("review");
    expect(snapshot.draftPages).toHaveLength(1);
    expect(getState(P).runId).toBe(reviewRunId);
  });

  it("does not evict active runs and cleans controllers and heartbeat timers", () => {
    clearOutlineStates();
    let now = 0;
    configureOutlineStateRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 100,
      maxTerminalRuns: 10,
    });

    const activePath = `${P}/active`;
    const activeController = newAbortController(activePath);
    transitionPhase(activePath, "surveying");
    startPlanningProgress(activePath, "scouting");
    startPlanningHeartbeat(activePath, 1_000);
    now = 10_000;
    expect(publicSnapshot(activePath).phase).toBe("surveying");
    expect(getAbortController(activePath)).toBe(activeController);

    const terminalPath = `${P}/terminal`;
    now = 0;
    const terminalController = newAbortController(terminalPath);
    transitionPhase(terminalPath, "surveying");
    setError(terminalPath, "done");
    now = 100;
    expect(publicSnapshot(terminalPath).phase).toBe("idle");
    expect(terminalController.signal.aborted).toBe(true);
    // The evicted run's token was released; the recreated idle state owns a
    // fresh, never-used one.
    expect(getAbortController(terminalPath)).not.toBe(terminalController);
    expect(getAbortController(terminalPath)?.signal.aborted).toBe(false);
    expect(getAbortController(activePath)).toBe(activeController);
    expect(publicSnapshot(activePath).phase).toBe("surveying");
  });

  it("bounds grace-expired terminal projects even with large retained output", () => {
    clearOutlineStates();
    let now = 0;
    configureOutlineStateRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 2,
    });

    const paths = Array.from({ length: 4 }, (_, index) => `${P}/terminal-${index}`);
    for (const [index, projectPath] of paths.entries()) {
      newAbortController(projectPath);
      transitionPhase(projectPath, "surveying");
      const pages = Array.from({ length: 20 }, (_, pageIndex) =>
        page(`${index}-${pageIndex}`),
      );
      patchState(projectPath, { batch: pages });
      for (const candidate of pages) {
        appendBatchStdout(projectPath, candidate.id, "x".repeat(40 * 1024));
      }
      appendOutlineStdout(projectPath, "z".repeat(OUTLINE_STDOUT_BYTES * 2));
      setError(projectPath, `finished-${index}`);
    }

    now = 100;
    // Any state access triggers the lazy cleanup. The oldest two terminal
    // projects fall out; the two newest remain available for polling.
    expect(publicSnapshot(paths[3]).errorMessage).toBe("finished-3");
    const owned = processGlobal(
      "runs.ownership",
      () => new Map<string, { runs: Map<string, unknown> }>(),
    ).get("outline")!.runs;
    expect(owned.size).toBe(2);
    expect(owned.has(paths[0])).toBe(false);
    expect(owned.has(paths[1])).toBe(false);

    for (const projectPath of paths.slice(2)) {
      const snapshot = publicSnapshot(projectPath);
      const batchBytes = snapshot.batch.reduce(
        (total, candidate) => total + Buffer.byteLength(candidate.stdout, "utf8"),
        0,
      );
      expect(batchBytes).toBeLessThanOrEqual(BATCH_STDOUT_RUN_BYTES);
      expect(Buffer.byteLength(snapshot.outlineStdout, "utf8")).toBeLessThanOrEqual(
        OUTLINE_STDOUT_BYTES,
      );
      expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThan(
        512 * 1024,
      );
    }
  });
});
