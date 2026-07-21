import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planningRunHistoryPath } from "./layout";
import {
  PLANNING_RUN_HISTORY_LIMIT,
  readPlanningRunHistory,
  upsertPlanningRunHistory,
} from "./planning-throughput-history";
import type { PlanningRunSummary } from "./planning-throughput";

let wikiDir: string;

const summary = (index: number): PlanningRunSummary => ({
  runId: `run-${index}`,
  startedAt: `2026-07-21T10:00:${String(index).padStart(2, "0")}.000Z`,
  finishedAt: `2026-07-21T10:01:${String(index).padStart(2, "0")}.000Z`,
  status: "completed",
  phaseDurationsMs: { batching: 1_000 },
  elapsedMs: 60_000,
  planningCalls: 1,
  generationCalls: 1,
  estimatedPlanningTokens: 10,
  estimatedGenerationTokens: 10,
  scoutCacheHits: 0,
  scoutCacheMisses: 1,
  validationRetries: 0,
  approvedPages: 1,
  successfulPages: 1,
  failedPages: 0,
  pagesPerHour: 3_600,
  groupedGenerationCalls: 0,
  groupedPages: 0,
  avoidedGenerationCalls: 0,
  speculativeAgentCalls: 0,
  speculativeCacheHits: 0,
  speculativeDiscarded: 0,
  hiddenPlanningMs: 0,
  foregroundWaitSavedMs: 0,
});

beforeEach(async () => {
  wikiDir = await mkdtemp(join(tmpdir(), "planning-throughput-history-"));
});

afterEach(async () => {
  await rm(wikiDir, { recursive: true, force: true });
});

describe("Planning throughput history", () => {
  it("survives a fresh read and updates a run in place", async () => {
    await upsertPlanningRunHistory(wikiDir, summary(1));
    await upsertPlanningRunHistory(wikiDir, { ...summary(1), status: "cancelled" });

    const parsedFromDisk = JSON.parse(
      await readFile(planningRunHistoryPath(wikiDir), "utf8"),
    ) as unknown[];
    expect(parsedFromDisk).toHaveLength(1);
    expect(await readPlanningRunHistory(wikiDir)).toMatchObject([
      { runId: "run-1", status: "cancelled" },
    ]);
  });

  it("bounds retained history to the newest runs", async () => {
    for (let index = 0; index < PLANNING_RUN_HISTORY_LIMIT + 3; index++) {
      await upsertPlanningRunHistory(wikiDir, summary(index));
    }

    const history = await readPlanningRunHistory(wikiDir);
    expect(history).toHaveLength(PLANNING_RUN_HISTORY_LIMIT);
    expect(history[0].runId).toBe(`run-${PLANNING_RUN_HISTORY_LIMIT + 2}`);
    expect(history.at(-1)?.runId).toBe("run-3");
  });

  it("treats corrupt machine-local history as empty", async () => {
    await upsertPlanningRunHistory(wikiDir, summary(1));
    await writeFile(planningRunHistoryPath(wikiDir), "not json", "utf8");
    expect(await readPlanningRunHistory(wikiDir)).toEqual([]);
  });
});
