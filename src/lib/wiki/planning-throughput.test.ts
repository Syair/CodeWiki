import { describe, expect, it, vi } from "vitest";
import { emptyUsage } from "./token-usage";
import {
  emptyPlanningThroughput,
  recordApprovedPages,
  recordCoverageRecompute,
  recordGroupedGeneration,
  recordPreparation,
  recordSpeculativePlanning,
  recordScoutCacheResult,
  recordValidationRetry,
  resumePlanningThroughput,
  summarizePlanningThroughput,
  transitionPlanningThroughput,
} from "./planning-throughput";

describe("Planning throughput", () => {
  it("reports phase time, calls, tokens, cache results, retries, and successful pages", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:01.000Z");
    recordPreparation(throughput, 1_000);
    transitionPlanningThroughput(throughput, "surveying", "2026-07-21T10:00:02.000Z");
    transitionPlanningThroughput(throughput, "outlining", "2026-07-21T10:00:04.000Z");
    transitionPlanningThroughput(throughput, "review", "2026-07-21T10:00:07.000Z");
    transitionPlanningThroughput(throughput, "batching", "2026-07-21T10:00:08.000Z");
    recordCoverageRecompute(throughput, 500);
    recordScoutCacheResult(throughput, "miss");
    recordScoutCacheResult(throughput, "hit");
    recordValidationRetry(throughput);
    recordApprovedPages(throughput, 2);
    recordGroupedGeneration(throughput, 2);
    recordSpeculativePlanning(throughput, {
      agentCalls: 2,
      cacheHits: 1,
      discarded: 1,
      hiddenMs: 750,
      foregroundWaitSavedMs: 750,
    });

    const usage = emptyUsage();
    usage.planning = { calls: 3, promptTokens: 100, outputTokens: 50 };
    usage.generation = { calls: 2, promptTokens: 80, outputTokens: 20 };
    const summary = summarizePlanningThroughput({
      throughput,
      tokenUsage: usage,
      pages: [{ status: "done" }, { status: "done" }],
      status: "completed",
      now: "2026-07-21T10:00:10.000Z",
    });

    expect(summary).toMatchObject({
      status: "completed",
      elapsedMs: 10_000,
      planningCalls: 3,
      generationCalls: 2,
      estimatedPlanningTokens: 150,
      estimatedGenerationTokens: 100,
      scoutCacheHits: 1,
      scoutCacheMisses: 1,
      validationRetries: 1,
      approvedPages: 2,
      successfulPages: 2,
      failedPages: 0,
      groupedGenerationCalls: 1,
      groupedPages: 2,
      avoidedGenerationCalls: 1,
      speculativeAgentCalls: 2,
      speculativeCacheHits: 1,
      speculativeDiscarded: 1,
      hiddenPlanningMs: 750,
      foregroundWaitSavedMs: 750,
    });
    expect(summary.phaseDurationsMs).toMatchObject({
      preparing: 1_000,
      idle: 1_000,
      surveying: 2_000,
      outlining: 3_000,
      review: 1_000,
      batching: 2_000,
      coverage: 500,
    });
    expect(summary.pagesPerHour).toBe(3_600);
  });

  it("keeps cancellation and partial failure truthful", () => {
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    transitionPlanningThroughput(throughput, "batching", "2026-07-21T10:00:01.000Z");
    recordApprovedPages(throughput, 3);
    const partial = summarizePlanningThroughput({
      throughput,
      tokenUsage: emptyUsage(),
      pages: [{ status: "done" }, { status: "failed" }, { status: "queued" }],
      status: "cancelled",
      now: "2026-07-21T10:00:03.000Z",
    });

    expect(partial).toMatchObject({
      status: "cancelled",
      approvedPages: 3,
      successfulPages: 1,
      failedPages: 1,
    });
    expect(partial.pagesPerHour).toBe(1_800);
  });

  it("resumes the same run after a terminal re-propose", () => {
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    throughput.status = "failed";
    throughput.finishedAt = "2026-07-21T10:00:02.000Z";

    resumePlanningThroughput(throughput, "error", "2026-07-21T10:00:03.000Z");

    expect(throughput.status).toBe("running");
    expect(throughput.finishedAt).toBeUndefined();
    expect(throughput.currentPhase).toBe("error");
  });
});
