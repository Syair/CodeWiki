import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { planningRunHistoryPath } from "@/lib/wiki/store/layout";
import {
  PLANNING_RUN_HISTORY_LIMIT,
  readPlanningRunHistory,
  upsertPlanningRunHistory,
} from "./planning-throughput-history";
import {
  emptyPlanningThroughput,
  invocationRecordFromCall,
  recordInvocation,
  summarizePlanningThroughput,
  type PlanningRunSummary,
} from "./planning-throughput";
import { emptyUsage } from "@/lib/agents/token-usage";
import { scratchDir } from "@/test/scratch-dir";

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
});

beforeEach(async () => {
  wikiDir = await scratchDir("planning-throughput-history-");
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
    ) as { version: number; runs: unknown[] };
    expect(parsedFromDisk.version).toBe(1);
    expect(parsedFromDisk.runs).toHaveLength(1);
    expect(await readPlanningRunHistory(wikiDir)).toMatchObject([
      { runId: "run-1", status: "cancelled" },
    ]);
  });

  it("never downgrades a cancelled run to completed", async () => {
    // Cancelling during `batching` records `cancelled` at once; `runBatch` then
    // drains its SIGTERMed children and closes the same runId out again, and a
    // batch with any landed page infers "completed". The user's decision wins.
    await upsertPlanningRunHistory(wikiDir, { ...summary(1), status: "cancelled" });
    await upsertPlanningRunHistory(wikiDir, {
      ...summary(1),
      status: "completed",
      successfulPages: 3,
    });

    const history = await readPlanningRunHistory(wikiDir);
    expect(history).toHaveLength(1);
    expect(history[0].status).toBe("cancelled");
    // The later reporter's counters are the more complete ones and survive.
    expect(history[0].successfulPages).toBe(3);
  });

  it("still lets a cancelled run be corrected to failed, and other runs complete", async () => {
    await upsertPlanningRunHistory(wikiDir, { ...summary(1), status: "cancelled" });
    await upsertPlanningRunHistory(wikiDir, { ...summary(1), status: "failed" });
    await upsertPlanningRunHistory(wikiDir, summary(2));

    const history = await readPlanningRunHistory(wikiDir);
    expect(history.find((item) => item.runId === "run-1")?.status).toBe("failed");
    expect(history.find((item) => item.runId === "run-2")?.status).toBe("completed");
  });

  it("bounds retained history to the newest runs", async () => {
    // Start at capacity so just the three evictions need a real lock and write.
    const path = planningRunHistoryPath(wikiDir);
    const runs = Array.from({ length: PLANNING_RUN_HISTORY_LIMIT }, (_, index) => summary(index)).reverse();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, runs }));
    for (let index = PLANNING_RUN_HISTORY_LIMIT; index < PLANNING_RUN_HISTORY_LIMIT + 3; index++) {
      await upsertPlanningRunHistory(wikiDir, summary(index));
    }

    const history = await readPlanningRunHistory(wikiDir);
    expect(JSON.parse(await readFile(path, "utf8")).runs).toEqual(history);
    expect(history).toHaveLength(PLANNING_RUN_HISTORY_LIMIT);
    expect(history[0].runId).toBe(`run-${PLANNING_RUN_HISTORY_LIMIT + 2}`);
    expect(history.at(-1)?.runId).toBe("run-3");
  });

  it("treats corrupt machine-local history as empty", async () => {
    await upsertPlanningRunHistory(wikiDir, summary(1));
    await writeFile(planningRunHistoryPath(wikiDir), "not json", "utf8");
    expect(await readPlanningRunHistory(wikiDir)).toEqual([]);
  });

  it("reads a record written before runs recorded their Agent", async () => {
    // The on-disk format only ever grows optional fields, so a file written by
    // an older CodeWiki must still parse — and a record with no `agent` is what
    // the recent-runs list renders as "unknown", not a reason to drop the run.
    await mkdir(dirname(planningRunHistoryPath(wikiDir)), { recursive: true });
    await writeFile(
      planningRunHistoryPath(wikiDir),
      JSON.stringify([{ ...summary(1), foregroundWaitSavedMs: 120 }], null, 2),
      "utf8",
    );

    const history = await readPlanningRunHistory(wikiDir);

    expect(history).toHaveLength(1);
    expect(history[0].runId).toBe("run-1");
    expect(history[0].agent).toBeUndefined();
  });

  it("keeps pre-COD-106 summaries readable alongside attributed ones", async () => {
    // The fixture above IS the COD-95 shape — no stageCosts/invocations.
    await upsertPlanningRunHistory(wikiDir, summary(1));
    const attributed: PlanningRunSummary = {
      ...summary(2),
      stageCosts: [
        {
          stage: "merge",
          calls: 1,
          avoidedCalls: 0,
          speculativeCalls: 0,
          providerReportedCalls: 1,
          promptTokens: 10,
          outputTokens: 5,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          apiRounds: 1,
          toolCalls: {},
          retries: 0,
          durationMs: 100,
          failures: 0,
          terminalReasons: { completed: 1 },
        },
      ],
      invocations: [],
      droppedInvocations: 0,
    };
    await upsertPlanningRunHistory(wikiDir, attributed);

    const history = await readPlanningRunHistory(wikiDir);
    expect(history).toHaveLength(2);
    expect(history.find((item) => item.runId === "run-1")?.stageCosts).toBeUndefined();
    expect(history.find((item) => item.runId === "run-2")?.stageCosts).toHaveLength(1);
  });

  it("never persists prompts, source text, or credentials from a metered run", async () => {
    // Redaction regression (COD-106): drive a real call whose prompt and
    // output carry a fake API key and source content through the record
    // builder and into the persisted history, then scan the raw file.
    const secretKey = "sk-FAKE-1234567890abcdef";
    const sourceText = "export const PRIVATE_TOKEN = 'hunter2';";
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    recordInvocation(
      throughput,
      invocationRecordFromCall({
        call: {
          prompt: `Authorization: Bearer ${secretKey}\n${sourceText}`,
          output: `I read this source: ${sourceText}`,
          code: 0,
          durationMs: 50,
          attribution: { stage: "scout", unit: "area:auth" },
          invocation: {
            transport: "api",
            terminalReason: "completed",
            apiRounds: 2,
            toolCalls: { read_file: 1 },
            retries: 0,
            requestChars: 80,
            responseChars: 60,
            toolResultChars: 400,
          },
        },
        agent: { id: "deepseek", model: "deepseek-v4-flash" },
      }),
    );
    const runSummary = summarizePlanningThroughput({
      throughput,
      tokenUsage: emptyUsage(),
      pages: [],
      status: "completed",
      now: "2026-07-21T10:00:10.000Z",
    });
    await upsertPlanningRunHistory(wikiDir, runSummary);

    const raw = await readFile(planningRunHistoryPath(wikiDir), "utf8");
    expect(raw).not.toContain(secretKey);
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("PRIVATE_TOKEN");
    expect(raw).not.toContain("Bearer");
    // The attribution itself did survive.
    expect(raw).toContain('"stage":"scout"');
    expect(raw).toContain('"read_file":1');
  });
});
