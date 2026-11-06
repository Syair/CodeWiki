import { describe, expect, it, vi } from "vitest";
import type { AgentCall } from "@/lib/agents/metered";
import { emptyUsage } from "@/lib/agents/token-usage";
import {
  aggregateStageCosts,
  avoidedInvocationRecord,
  emptyPlanningThroughput,
  invocationRecordFromCall,
  MAX_INVOCATION_RECORDS,
  recordApprovedPages,
  recordCoverageRecompute,
  recordGroupedGeneration,
  recordInvocation,
  recordPreparation,
  recordSpeculativePlanning,
  recordScoutCacheResult,
  recordValidationRetry,
  resumePlanningThroughput,
  summarizePlanningThroughput,
  transitionPlanningThroughput,
  type PlanningInvocationRecord,
} from "./planning-throughput";
import { AGENTS } from "@/lib/agents/catalog";

/** The catalog's DeepSeek facts, as resolution hands them to the adapter. */
const DEEPSEEK_API = AGENTS.find((entry) => entry.id === "deepseek")!.api!;
const DEEPSEEK = { api: DEEPSEEK_API, model: DEEPSEEK_API.defaultModel };

const call = (over: Partial<AgentCall> = {}): AgentCall => ({
  prompt: "p".repeat(40),
  output: "o".repeat(20),
  code: 0,
  durationMs: 120,
  ...over,
});

const record = (over: Partial<PlanningInvocationRecord> = {}): PlanningInvocationRecord => ({
  stage: "scout",
  agentId: "deepseek",
  model: "deepseek-v4-flash",
  tokens: { source: "provider", promptTokens: 100, outputTokens: 10 },
  durationMs: 100,
  terminalReason: "completed",
  ...over,
});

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
    });
    // `foregroundWaitSavedMs` is counted on the live run but deliberately not
    // carried into the summary: nothing renders it, and today it is exactly
    // `hiddenPlanningMs` restated.
    expect(summary).not.toHaveProperty("foregroundWaitSavedMs");
    expect(throughput.foregroundWaitSavedMs).toBe(750);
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

describe("invocation cost attribution (COD-106)", () => {
  it("builds a provider-sourced record from an API call with adapter telemetry", () => {
    const built = invocationRecordFromCall({
      call: call({
        usage: {
          inputTokens: 500,
          outputTokens: 60,
          cachedInputTokens: 200,
          reasoningTokens: 30,
        },
        attribution: { stage: "scout", unit: "area:auth" },
        invocation: {
          transport: "api",
          terminalReason: "completed",
          queueMs: 0, executionMs: 120,
          apiRounds: 5,
          toolCalls: { read_file: 3, search_text: 1 },
          retries: 1,
          requestChars: 40,
          responseChars: 20,
          toolResultChars: 900,
        },
      }),
      agent: { id: "deepseek", model: "deepseek-v4-flash" },
    });
    expect(built).toEqual({
      stage: "scout",
      unit: "area:auth",
      agentId: "deepseek",
      model: "deepseek-v4-flash",
      transport: "api",
      tokens: {
        source: "provider",
        promptTokens: 500,
        outputTokens: 60,
        cachedInputTokens: 200,
        reasoningTokens: 30,
      },
      apiRounds: 5,
      queueMs: 0, executionMs: 120,
      toolCalls: { read_file: 3, search_text: 1 },
      retries: 1,
      durationMs: 120,
      terminalReason: "completed",
      requestChars: 40,
      responseChars: 20,
      toolResultChars: 900,
    });
  });

  it("estimates tokens for CLI calls and marks tool internals unavailable, not zero", () => {
    const built = invocationRecordFromCall({
      call: call({
        attribution: { stage: "merge" },
        invocation: { transport: "cli", terminalReason: "completed" },
      }),
      agent: { id: "claude", model: null },
    });
    expect(built.tokens).toEqual({
      source: "estimated",
      promptTokens: 10, // 40 chars / 4
      outputTokens: 5,
    });
    // Unobservable CLI internals stay absent — no fabricated API parity.
    expect(built).not.toHaveProperty("apiRounds");
    expect(built).not.toHaveProperty("toolCalls");
    expect(built).not.toHaveProperty("retries");
  });

  it("marks tokens unavailable when a failed call produced nothing to estimate from", () => {
    const built = invocationRecordFromCall({
      call: call({ code: 143, output: "" }),
      agent: { id: "deepseek", model: "m" },
    });
    expect(built.tokens).toEqual({
      source: "unavailable",
      promptTokens: 0,
      outputTokens: 0,
    });
    expect(built.terminalReason).toBe("cancelled");
    expect(built.stage).toBe("other"); // unattributed, never guessed
  });

  it("falls back to the sink's stage when the call carries no attribution", () => {
    const built = invocationRecordFromCall({
      call: call(),
      agent: { id: "claude", model: null },
      fallbackStage: "generation",
    });
    expect(built.stage).toBe("generation");
  });

  it("bounds the invocation log and counts what it dropped", () => {
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    for (let i = 0; i < MAX_INVOCATION_RECORDS + 7; i++) {
      recordInvocation(throughput, record());
    }
    expect(throughput.invocations).toHaveLength(MAX_INVOCATION_RECORDS);
    expect(throughput.droppedInvocations).toBe(7);
  });

  it("clamps unit ids and tool-name histograms at the recording chokepoint", () => {
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    recordInvocation(
      throughput,
      record({
        unit: "x".repeat(500),
        toolCalls: Object.fromEntries(
          Array.from({ length: 20 }, (_, i) => [`tool-${i}`, 1]),
        ),
      }),
    );
    expect(throughput.invocations[0].unit).toHaveLength(120);
    expect(Object.keys(throughput.invocations[0].toolCalls ?? {})).toHaveLength(8);
  });

  it("aggregates stages without counting avoided invocations as real calls", () => {
    const costs = aggregateStageCosts([
      record({
        apiRounds: 3,
        toolCalls: { read_file: 2 },
        retries: 1,
        transport: "api",
      }),
      record({
        tokens: { source: "estimated", promptTokens: 40, outputTokens: 4 },
        apiRounds: 2,
        toolCalls: { read_file: 1, list_files: 4 },
        terminalReason: "tool-budget-exhausted",
      }),
      avoidedInvocationRecord({
        stage: "scout",
        unit: "area:auth",
        agent: { id: "deepseek", model: "m" },
      }),
      record({ stage: "merge", speculative: true }),
    ]);
    expect(costs).toEqual([
      expect.objectContaining({
        stage: "scout",
        calls: 2,
        avoidedCalls: 1,
        providerReportedCalls: 1,
        promptTokens: 140,
        outputTokens: 14,
        apiRounds: 5,
        toolCalls: { read_file: 3, list_files: 4 },
        retries: 1,
        failures: 1,
        terminalReasons: { completed: 1, "tool-budget-exhausted": 1 },
      }),
      expect.objectContaining({ stage: "merge", calls: 1, speculativeCalls: 1 }),
    ]);
  });

  it("attributes a multi-round DeepSeek invocation end to end (fake provider → summary)", async () => {
    // Deterministic fake provider: two tool rounds, then a final answer.
    const { createDeepSeekAgent } = await import("@/lib/agents/deepseek");
    const { meteredAgent } = await import("@/lib/agents/metered");
    let request = 0;
    const fetchImpl = (async () => {
      request += 1;
      const body =
        request <= 2
          ? {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: `call-${request}`,
                        type: "function",
                        function: {
                          name: request === 1 ? "list_files" : "read_file",
                          arguments: "{}",
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }
          : {
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "scouted" },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 30 },
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const base = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute: async () => '{"ok":true}' }),
    });
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    const metered = meteredAgent(base, (observed) =>
      recordInvocation(
        throughput,
        invocationRecordFromCall({ call: observed, agent: base }),
      ),
    );

    await metered.invoke("scout the slice", {
      cwd: "/repo",
      attribution: { stage: "scout", unit: "area:auth" },
    });

    const summary = summarizePlanningThroughput({
      throughput,
      tokenUsage: emptyUsage(),
      pages: [],
      status: "completed",
      now: "2026-07-21T10:00:10.000Z",
    });
    expect(summary.invocations).toEqual([
      expect.objectContaining({
        stage: "scout",
        unit: "area:auth",
        agentId: "deepseek",
        transport: "api",
        apiRounds: 3,
        toolCalls: { list_files: 1, read_file: 1 },
        terminalReason: "completed",
        tokens: expect.objectContaining({
          source: "provider",
          promptTokens: 320,
          outputTokens: 50,
        }),
      }),
    ]);
    expect(summary.stageCosts).toEqual([
      expect.objectContaining({
        stage: "scout",
        calls: 1,
        providerReportedCalls: 1,
        apiRounds: 3,
        toolCalls: { list_files: 1, read_file: 1 },
      }),
    ]);
  });

  it("summarizes stage costs and names the stage behind a tool-budget failure", () => {
    const throughput = emptyPlanningThroughput("2026-07-21T10:00:00.000Z");
    recordInvocation(throughput, record({ unit: "area:auth" }));
    recordInvocation(
      throughput,
      record({ stage: "merge", terminalReason: "tool-budget-exhausted" }),
    );
    const summary = summarizePlanningThroughput({
      throughput,
      tokenUsage: emptyUsage(),
      pages: [],
      status: "failed",
      now: "2026-07-21T10:00:10.000Z",
    });
    expect(summary.budgetExhausted).toEqual({ stage: "merge" });
    expect(summary.stageCosts?.map((cost) => cost.stage)).toEqual(["scout", "merge"]);
    expect(summary.invocations).toHaveLength(2);
    expect(summary.droppedInvocations).toBe(0);
  });
});
