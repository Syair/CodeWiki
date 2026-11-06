import { describe, expect, it } from "vitest";

import type { AgentCall } from "@/lib/agents/metered";

import { buildTrial, classifyFailure, observeCalls } from "./trial";
import type { ScorerVerdict } from "./types";

/** An API-transport call: exact usage, full invocation telemetry. */
function apiCall(over: Partial<AgentCall> = {}): AgentCall {
  return {
    prompt: "p",
    output: "o",
    code: 0,
    durationMs: 1000,
    usage: { inputTokens: 100, outputTokens: 20 },
    invocation: {
      transport: "api",
      terminalReason: "completed",
      apiRounds: 3,
      toolCalls: { read_file: 2 },
      retries: 0,
    },
    ...over,
  };
}

/** A CLI-transport call: no usage, no rounds, no tool counts (`AgentInvocationTelemetry`). */
function cliCall(over: Partial<AgentCall> = {}): AgentCall {
  return {
    prompt: "a".repeat(400),
    output: "b".repeat(80),
    code: 0,
    durationMs: 1000,
    invocation: { transport: "cli", terminalReason: "completed" },
    ...over,
  };
}

describe("observeCalls", () => {
  it("sums exact usage across the calls one trial made", () => {
    const o = observeCalls([apiCall(), apiCall()]);

    expect(o.usage).toEqual({
      source: "provider",
      value: { inputTokens: 200, outputTokens: 40 },
    });
  });

  it("sums rounds and retries across calls", () => {
    const o = observeCalls([
      apiCall(),
      apiCall({
        invocation: {
          transport: "api",
          terminalReason: "completed",
          apiRounds: 5,
          toolCalls: { search_text: 1 },
          retries: 2,
        },
      }),
    ]);

    expect(o.telemetry.apiRounds).toEqual({ source: "provider", value: 8 });
    expect(o.telemetry.retries).toEqual({ source: "provider", value: 2 });
  });

  it("merges tool histograms across calls", () => {
    const o = observeCalls([apiCall(), apiCall()]);

    expect(o.telemetry.toolCalls).toEqual({
      source: "provider",
      value: { read_file: 4 },
    });
  });

  it("estimates tokens for a transport that reports none, and says so", () => {
    const o = observeCalls([cliCall()]);

    // chars / 4, the same approximation the rest of CodeWiki uses.
    expect(o.usage).toEqual({
      source: "estimated",
      value: { inputTokens: 100, outputTokens: 20 },
    });
  });

  it("degrades a mixed trial to estimated rather than claiming measurement", () => {
    expect(observeCalls([apiCall(), cliCall()]).usage.source).toBe("estimated");
  });

  it("reports rounds unavailable when any call could not observe them", () => {
    const o = observeCalls([apiCall(), cliCall()]);

    // Summing only the API call would present a partial count as a total.
    expect(o.telemetry.apiRounds).toEqual({ source: "unavailable" });
    expect(o.telemetry.toolCalls).toEqual({ source: "unavailable" });
    expect(o.telemetry.retries).toEqual({ source: "unavailable" });
  });

  it("omits cached and reasoning tokens no call observed", () => {
    const o = observeCalls([apiCall()]);

    if (o.usage.source === "unavailable") throw new Error("expected usage");
    expect("cachedInputTokens" in o.usage.value).toBe(false);
    expect("reasoningTokens" in o.usage.value).toBe(false);
  });

  it("sums cached and reasoning tokens when the provider reports them", () => {
    const o = observeCalls([
      apiCall({
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 60,
          reasoningTokens: 8,
        },
      }),
      apiCall(),
    ]);

    if (o.usage.source === "unavailable") throw new Error("expected usage");
    expect(o.usage.value.cachedInputTokens).toBe(60);
    expect(o.usage.value.reasoningTokens).toBe(8);
  });

  it("takes the terminal reason from the call that ended the trial", () => {
    const o = observeCalls([
      apiCall(),
      apiCall({
        invocation: {
          transport: "api",
          terminalReason: "tool-budget-exhausted",
          apiRounds: 24,
          toolCalls: {},
          retries: 0,
        },
      }),
    ]);

    expect(o.telemetry.terminalReason).toBe("tool-budget-exhausted");
  });

  it("falls back to the exit code when a call carries no invocation telemetry", () => {
    expect(observeCalls([{ prompt: "p", output: "o", code: 0, durationMs: 1 }]).telemetry.terminalReason).toBe("completed");
    expect(observeCalls([{ prompt: "p", output: "", code: 143, durationMs: 1 }]).telemetry.terminalReason).toBe("cancelled");
    expect(observeCalls([{ prompt: "p", output: "", code: 1, durationMs: 1 }]).telemetry.terminalReason).toBe("error");
  });

  it("reports everything unavailable when the trial made no Agent call at all", () => {
    const o = observeCalls([]);

    expect(o.usage).toEqual({ source: "unavailable" });
    expect(o.telemetry.terminalReason).toBe("error");
    expect(o.telemetry.apiRounds).toEqual({ source: "unavailable" });
  });
});

describe("buildTrial without an Agent call (COD-212)", () => {
  const verdict = { success: true, scores: { recall: 1, precision: 1, f1: 1 }, notes: {} };
  const base = {
    runId: "r",
    caseId: "diff-a",
    workflow: "diff" as const,
    trialIndex: 0,
    durationMs: 10,
    calls: [],
  };

  it("records a scored trial that needed no Agent as a completed zero", () => {
    const t = buildTrial({ ...base, verdict, thrown: false });
    expect(t.failure).toBeNull();
    expect(t.telemetry.terminalReason).toBe("completed");
    expect(t.telemetry.apiRounds).toEqual({ source: "provider", value: 0 });
    expect(t.usage).toEqual({ source: "provider", value: { inputTokens: 0, outputTokens: 0 } });
  });

  it("still records a trial that threw before any call as an error", () => {
    const t = buildTrial({ ...base, verdict: null, thrown: true });
    expect(t.failure).toBe("error");
    expect(t.usage).toEqual({ source: "unavailable" });
  });
});

describe("classifyFailure", () => {
  it("returns null for a clean trial that produced an output", () => {
    expect(
      classifyFailure({ terminalReason: "completed", thrown: false, hasOutput: true }),
    ).toBeNull();
  });

  it("prefers the Agent's own terminal reason, the most specific evidence", () => {
    expect(
      classifyFailure({
        terminalReason: "tool-budget-exhausted",
        thrown: true,
        hasOutput: false,
      }),
    ).toBe("tool-budget-exhausted");
  });

  it("reports a driver-side throw when the Agent itself completed", () => {
    expect(
      classifyFailure({ terminalReason: "completed", thrown: true, hasOutput: false }),
    ).toBe("error");
  });

  it("reports an unreadable result when the Agent completed and nothing threw", () => {
    expect(
      classifyFailure({ terminalReason: "completed", thrown: false, hasOutput: false }),
    ).toBe("output-unparseable");
  });

  it("reports a workflow refusal the Agent had no error for", () => {
    // Generation completed cleanly and still published nothing.
    expect(
      classifyFailure({
        terminalReason: "completed",
        thrown: false,
        hasOutput: true,
        workflowFailure: "validation-failed",
      }),
    ).toBe("validation-failed");
  });

  it("still prefers the Agent's reason over a workflow refusal", () => {
    expect(
      classifyFailure({
        terminalReason: "tool-budget-exhausted",
        thrown: false,
        hasOutput: true,
        workflowFailure: "validation-failed",
      }),
    ).toBe("tool-budget-exhausted");
  });

  it("classifies cancellation as such rather than as a generic error", () => {
    expect(
      classifyFailure({ terminalReason: "cancelled", thrown: false, hasOutput: false }),
    ).toBe("cancelled");
  });
});

describe("buildTrial", () => {
  const verdict: ScorerVerdict = {
    success: true,
    scores: { recall: 0.8, precision: 1, f1: 0.889 },
    notes: { validationAttempt: 1 },
  };

  const base = {
    runId: "bench-20260904-1200-ab12",
    caseId: "flow-agent-capacity-pool",
    workflow: "flow" as const,
    trialIndex: 2,
    durationMs: 22_400,
    calls: [apiCall()],
    thrown: false,
  };

  it("carries the verdict through as success, scores and notes", () => {
    const t = buildTrial({ ...base, verdict });

    expect(t.success).toBe(true);
    expect(t.scores).toEqual(verdict.scores);
    expect(t.notes).toEqual(verdict.notes);
    expect(t.failure).toBeNull();
  });

  it("records an unscoreable trial with null scores, not zeroes", () => {
    const t = buildTrial({ ...base, verdict: null });

    expect(t.scores).toBeNull();
    expect(t.success).toBe(false);
    expect(t.failure).toBe("output-unparseable");
  });

  it("keeps a scored failure distinct from an unscoreable one", () => {
    const missed: ScorerVerdict = {
      success: false,
      scores: { recall: 0.5, precision: 1, f1: 0.667 },
      notes: {},
    };
    const t = buildTrial({ ...base, verdict: missed });

    // Scored, so there is no failure category — the scores say what happened.
    expect(t.failure).toBeNull();
    expect(t.success).toBe(false);
    expect(t.scores?.recall).toBe(0.5);
  });

  it("uses the trial's wall clock, not the sum of its Agent calls", () => {
    const t = buildTrial({
      ...base,
      calls: [apiCall({ durationMs: 500 }), apiCall({ durationMs: 500 })],
      verdict,
    });

    expect(t.durationMs).toBe(22_400);
  });

  it("reports tool retrieval unavailable when no trace observed the read path", () => {
    expect(buildTrial({ ...base, verdict }).toolRetrieval).toEqual({
      source: "unavailable",
    });
  });

  it("carries the trace's tool retrieval through", () => {
    const toolRetrieval = {
      source: "provider" as const,
      value: { recallAt3: 0.5, recallAt5: 1, reciprocalRank: 0.5 },
    };
    expect(buildTrial({ ...base, verdict, toolRetrieval }).toolRetrieval).toEqual(toolRetrieval);
  });

  it("marks a Page that never validated as a failure, not a zero score", () => {
    const t = buildTrial({
      ...base,
      verdict: { success: false, scores: { recall: 0, precision: 0, f1: 0 }, notes: {} },
      workflowFailure: "validation-failed",
    });

    expect(t.failure).toBe("validation-failed");
    expect(t.scores).toEqual({ recall: 0, precision: 0, f1: 0 });
  });

  it("discards scores when the Agent itself failed — nothing was written to score", () => {
    const t = buildTrial({
      ...base,
      calls: [
        apiCall({
          invocation: {
            transport: "api",
            terminalReason: "malformed-response",
            apiRounds: 6,
            toolCalls: {},
            retries: 0,
          },
        }),
      ],
      // A scorer still ran and produced zeroes; they are not a measurement.
      verdict: { success: false, scores: { recall: 0, precision: 0, f1: 0 }, notes: {} },
    });

    expect(t.scores).toBeNull();
    expect(t.failure).toBe("malformed-response");
  });

  it("keeps a validation zero, which the Agent did earn", () => {
    const t = buildTrial({
      ...base,
      verdict: { success: false, scores: { recall: 0, precision: 0, f1: 0 }, notes: {} },
      workflowFailure: "validation-failed",
    });

    // The Agent wrote a Page and it was unusable — that is a measured zero.
    expect(t.scores).toEqual({ recall: 0, precision: 0, f1: 0 });
    expect(t.failure).toBe("validation-failed");
  });

  it("classifies a budget-exhausted run from its telemetry", () => {
    const t = buildTrial({
      ...base,
      calls: [
        apiCall({
          invocation: {
            transport: "api",
            terminalReason: "tool-budget-exhausted",
            apiRounds: 24,
            toolCalls: {},
            retries: 0,
          },
        }),
      ],
      verdict: null,
    });

    expect(t.failure).toBe("tool-budget-exhausted");
  });
});
