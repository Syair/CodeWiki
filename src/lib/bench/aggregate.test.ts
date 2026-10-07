import { describe, expect, it } from "vitest";

import { aggregateCase, aggregateRun, distribution, observedDistribution } from "./aggregate";
import type { BenchFingerprint, BenchTrial, Observed } from "./types";

/** A passing trial with everything observable; override per test. */
function trial(over: Partial<BenchTrial> = {}): BenchTrial {
  return {
    runId: "run-1",
    caseId: "flow-agent-capacity-pool",
    workflow: "flow",
    trialIndex: 0,
    durationMs: 22_400,
    success: true,
    scores: { recall: 0.83, precision: 1, f1: 0.907 },
    toolRetrieval: { source: "unavailable" },
    usage: { source: "provider", value: { inputTokens: 1000, outputTokens: 200 } },
    telemetry: {
      terminalReason: "completed",
      apiRounds: { source: "provider", value: 6 },
      toolCalls: { source: "provider", value: { read_file: 4 } },
      retries: { source: "provider", value: 0 },
    },
    failure: null,
    notes: { validationAttempt: 1 },
    ...over,
  };
}

describe("distribution", () => {
  it("uses nearest-rank percentiles rather than interpolating", () => {
    // Even count: p50 is the upper middle, not the average of 7 and 8.
    const d = distribution([6, 8, 7, 19]);

    expect(d.p50).toBe(8);
    expect(d.mean).toBeCloseTo(10, 6);
  });

  it("scores the worked example from the handbook", () => {
    const d = distribution([6, 8, 19, 7, 6]);

    expect(d.p50).toBe(7);
    expect(d.p95).toBe(19);
  });

  it("handles a single sample", () => {
    const d = distribution([42]);

    expect(d).toEqual({ p50: 42, p95: 42, mean: 42 });
  });

  it("throws on an empty sample rather than inventing a zero", () => {
    expect(() => distribution([])).toThrow(/empty/i);
  });
});

describe("observedDistribution", () => {
  it("aggregates when every trial observed the metric", () => {
    const samples: Observed<number>[] = [
      { source: "provider", value: 6 },
      { source: "provider", value: 8 },
      { source: "provider", value: 7 },
    ];
    const r = observedDistribution(samples);

    expect(r.source).toBe("provider");
    if (r.source === "unavailable") throw new Error("expected a distribution");
    expect(r.value.p50).toBe(7);
  });

  it("is unavailable when any single trial could not observe it", () => {
    const r = observedDistribution([
      { source: "provider", value: 6 },
      { source: "unavailable" },
    ]);

    // A partial sample would mix a CLI absence into API numbers.
    expect(r.source).toBe("unavailable");
  });

  it("degrades to estimated when any contributing sample was estimated", () => {
    const r = observedDistribution([
      { source: "provider", value: 6 },
      { source: "estimated", value: 8 },
    ]);

    expect(r.source).toBe("estimated");
  });

  it("is unavailable for an empty sample", () => {
    expect(observedDistribution([]).source).toBe("unavailable");
  });
});

describe("aggregateCase", () => {
  const trials: BenchTrial[] = [
    trial({ trialIndex: 0, durationMs: 22_400, success: true }),
    trial({ trialIndex: 1, durationMs: 31_100, success: true }),
    trial({
      trialIndex: 2,
      durationMs: 78_600,
      success: false,
      scores: null,
      failure: "tool-budget-exhausted",
      telemetry: {
        terminalReason: "tool-budget-exhausted",
        apiRounds: { source: "provider", value: 19 },
        toolCalls: { source: "provider", value: { search_text: 19 } },
        retries: { source: "provider", value: 0 },
      },
    }),
    trial({ trialIndex: 3, durationMs: 25_000, success: true }),
    trial({ trialIndex: 4, durationMs: 21_800, success: true }),
  ];

  it("counts failed trials in n and successRate", () => {
    const a = aggregateCase(trials);

    expect(a.n).toBe(5);
    expect(a.successRate).toBeCloseTo(0.8, 6);
  });

  it("excludes unscoreable trials from score distributions but not from n", () => {
    const a = aggregateCase(trials);

    expect(a.n).toBe(5);
    // Only the four scored trials contribute; all four scored 0.83.
    expect(a.scores?.recall.mean).toBeCloseTo(0.83, 6);
  });

  it("keeps the pathological run visible in the p95", () => {
    const a = aggregateCase(trials);

    expect(a.efficiency.durationMs.p50).toBe(25_000);
    expect(a.efficiency.durationMs.p95).toBe(78_600);
  });

  it("counts failures by bounded category", () => {
    const a = aggregateCase(trials);

    expect(a.failures["tool-budget-exhausted"]).toBe(1);
    expect(a.failures.completed).toBeUndefined();
  });

  it("reports null scores when no trial produced any", () => {
    const allFailed = trials.map((t) => ({ ...t, success: false, scores: null }));
    const a = aggregateCase(allFailed);

    expect(a.scores).toBeNull();
    expect(a.successRate).toBe(0);
  });

  it("marks efficiency unavailable when the transport could not observe it", () => {
    const cli = trials.map((t) => ({
      ...t,
      telemetry: { ...t.telemetry, apiRounds: { source: "unavailable" } as const },
    }));
    const a = aggregateCase(cli);

    expect(a.efficiency.apiRounds.source).toBe("unavailable");
    // Latency is still observable on every transport.
    expect(a.efficiency.durationMs.p50).toBe(25_000);
  });

  it("aggregates read-path retrieval only when every trial's trace observed it", () => {
    const observed = (recallAt5: number) =>
      trial({
        toolRetrieval: {
          source: "provider",
          value: { recallAt3: recallAt5, recallAt5, reciprocalRank: 1 },
        },
      });

    const all = aggregateCase([observed(1), observed(0.5)]);
    expect(all.retrieval.recallAt5).toEqual({
      source: "provider",
      value: { p50: 1, p95: 1, mean: 0.75 },
    });

    const partial = aggregateCase([observed(1), trial()]);
    expect(partial.retrieval.recallAt5).toEqual({ source: "unavailable" });
    expect(partial.retrieval.reciprocalRank).toEqual({ source: "unavailable" });
  });

  it("throws on an empty trial list rather than reporting a vacuous case", () => {
    expect(() => aggregateCase([])).toThrow(/empty/i);
  });
});

describe("aggregateRun", () => {
  const fingerprint = {} as BenchFingerprint;

  it("groups by case and preserves first-appearance order", () => {
    const r = aggregateRun("run-1", fingerprint, [
      trial({ caseId: "flow-b", trialIndex: 0 }),
      trial({ caseId: "flow-a", trialIndex: 0 }),
      trial({ caseId: "flow-b", trialIndex: 1 }),
    ]);

    expect(r.cases.map((c) => c.caseId)).toEqual(["flow-b", "flow-a"]);
    expect(r.cases[0].n).toBe(2);
    expect(r.cases[1].n).toBe(1);
  });

  it("carries the run id and fingerprint through unchanged", () => {
    const r = aggregateRun("run-1", fingerprint, [trial()]);

    expect(r.runId).toBe("run-1");
    expect(r.fingerprint).toBe(fingerprint);
  });
});
