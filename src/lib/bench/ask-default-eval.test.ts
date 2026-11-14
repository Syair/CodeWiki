import { describe, expect, it } from "vitest";
import {
  ASK_DEFAULT_GATES,
  coldTrialCost,
  evaluateCompositeGates,
  evaluatePrimaryGates,
  fisherTwoSided,
  pairedSuccessDifference,
  sharedPrefixTokens,
  summarizeArm,
  trialCost,
  traceTrialCosts,
  type QaTrialRecord,
} from "./ask-default-eval";
import type { TraceEvent } from "./trace";

function trial(caseId: string, trialIndex: number, success: boolean, over: Partial<QaTrialRecord> = {}): QaTrialRecord {
  return {
    caseId,
    trialIndex,
    durationMs: 10_000,
    success,
    scores: { recall: 1, precision: success ? 1 : 0.5, f1: 1 },
    usage: { source: "provider", value: { inputTokens: 20_000, outputTokens: 1_000, cachedInputTokens: 10_000 } },
    failure: null,
    notes: { unverifiedQuotes: 0 },
    ...over,
  };
}

/** `k` successes out of `n` trials on one question. */
function question(caseId: string, k: number, n: number, over: Partial<QaTrialRecord> = {}): QaTrialRecord[] {
  return Array.from({ length: n }, (_, i) => trial(caseId, i, i < k, over));
}

describe("trialCost", () => {
  it("prices cache hits, misses and output at the list prices", () => {
    // 10k missed × 0.30 + 10k hit × 0.006 + 1k out × 1.20, per million.
    expect(trialCost(trial("q", 0, true))).toBeCloseTo((10_000 * 0.3 + 10_000 * 0.006 + 1_000 * 1.2) / 1e6, 12);
  });

  it("is null when the provider reported no usage", () => {
    expect(trialCost({ usage: { source: "unavailable" } })).toBeNull();
  });
});

describe("summarizeArm", () => {
  it("counts strict precision, unverified quotes and failures per trial", () => {
    const s = summarizeArm([
      trial("a", 0, true),
      trial("a", 1, false, { notes: { unverifiedQuotes: 2 } }),
      trial("b", 0, false, { failure: "provider-error", scores: null, usage: { source: "unavailable" } }),
      trial("b", 1, true),
    ]);
    expect(s.n).toBe(4);
    expect(s.success).toBe(0.5);
    expect(s.strictPrecision).toBe(0.5);
    expect(s.unverified).toBe(0.25);
    expect(s.failed).toBe(1);
    // A trial that never produced scores counts as recalling nothing.
    expect(s.recall).toBe(0.75);
    // The trial with no usage is left out of the cost, not counted as free.
    expect(s.totalCost).toBeCloseTo(3 * trialCost(trial("x", 0, true))!, 12);
  });

  it("reports the upper of the two middle latencies for an even n, as COD-208 did", () => {
    const latencies = [4, 1, 3, 2].map((s, i) => trial("a", i, true, { durationMs: s * 1000 }));
    expect(summarizeArm(latencies).p50Ms).toBe(3000);
  });
});

describe("pairedSuccessDifference", () => {
  it("is deterministic for a seed", () => {
    const base = [...question("a", 2, 5), ...question("b", 3, 5), ...question("c", 1, 5)];
    const pack = [...question("a", 4, 5), ...question("b", 3, 5), ...question("c", 5, 5)];
    expect(pairedSuccessDifference(base, pack, { reps: 2_000 })).toEqual(
      pairedSuccessDifference(base, pack, { reps: 2_000 }),
    );
  });

  it("pools the point estimate over trials and brackets it", () => {
    const base = [...question("a", 2, 5), ...question("b", 3, 5)];
    const pack = [...question("a", 4, 5), ...question("b", 4, 5)];
    const d = pairedSuccessDifference(base, pack, { reps: 2_000 });
    expect(d.questions).toBe(2);
    expect(d.diff).toBeCloseTo(0.3, 12);
    expect(d.lo).toBeLessThanOrEqual(d.diff);
    expect(d.hi).toBeGreaterThanOrEqual(d.diff);
  });

  it("resamples questions, not trials: one question's swing widens the interval", () => {
    // Every gain sits on one question of ten; a trial-level interval would
    // call this certain, the question-level one must reach zero.
    const ids = Array.from({ length: 10 }, (_, i) => `q${i}`);
    const base = ids.flatMap((id) => question(id, 2, 5));
    const pack = ids.flatMap((id, i) => question(id, i === 0 ? 5 : 2, 5));
    const d = pairedSuccessDifference(base, pack, { reps: 4_000 });
    expect(d.diff).toBeCloseTo(0.06, 12);
    expect(d.lo).toBeLessThanOrEqual(0);
  });

  it("ignores a question only one arm ran", () => {
    const base = [...question("a", 1, 5), ...question("only-base", 5, 5)];
    const pack = question("a", 3, 5);
    const d = pairedSuccessDifference(base, pack, { reps: 500 });
    expect(d.questions).toBe(1);
    expect(d.diff).toBeCloseTo(0.4, 12);
  });

  it("is NaN with no shared question", () => {
    expect(pairedSuccessDifference(question("a", 1, 2), question("b", 1, 2)).diff).toBeNaN();
  });
});

describe("fisherTwoSided", () => {
  it("matches COD-208's reported p-values", () => {
    // routed turns 17/20 against 11/20; all turns 59/75 against 53/75; the study's 36/45 against 29/45.
    expect(fisherTwoSided(17, 20, 11, 20)).toBeCloseTo(0.0824, 3);
    expect(fisherTwoSided(59, 75, 53, 75)).toBeCloseTo(0.35, 2);
    expect(fisherTwoSided(36, 45, 29, 45)).toBeCloseTo(0.16, 2);
  });

  it("is 1 for identical proportions", () => {
    expect(fisherTwoSided(5, 10, 5, 10)).toBeCloseTo(1, 9);
  });
});

describe("evaluatePrimaryGates", () => {
  const heldOut = new Set(["h1", "h2"]);
  const base = [...question("o1", 3, 5), ...question("o2", 3, 5), ...question("h1", 3, 5), ...question("h2", 3, 5)];

  it("ships when every gate holds", () => {
    const pack = [...question("o1", 4, 5), ...question("o2", 4, 5), ...question("h1", 4, 5), ...question("h2", 3, 5)];
    const { gates, ship } = evaluatePrimaryGates({ base, pack, heldOut });
    expect(gates.map((g) => g.name)).toEqual([
      "success floor, all questions",
      "success floor, held-out questions",
      "unverified quotes",
      "failed trials",
      "cost bound",
      "latency bound",
    ]);
    expect(ship).toBe(true);
  });

  it("holds the success floor at exactly five points below", () => {
    // 60% base; 55% is on the floor and passes, 50% is below it.
    const ids = ["o1", "o2", "h1", "h2"];
    const base20 = ids.flatMap((id) => question(id, 3, 5));
    // 11/20 = 55%.
    const on = ids.flatMap((id, i) => question(id, i === 0 ? 2 : 3, 5));
    expect(evaluatePrimaryGates({ base: base20, pack: on, heldOut: new Set(["o2", "h1"]) }).gates[0]!.pass).toBe(true);
    const below = ids.flatMap((id, i) => question(id, i < 2 ? 2 : 3, 5));
    expect(evaluatePrimaryGates({ base: base20, pack: below, heldOut: new Set(["h1", "h2"]) }).gates[0]!.pass).toBe(false);
  });

  it("passes a rate exactly on a boundary that floating point would put past it", () => {
    // 4/20 against 3/20 is exactly 5 points below; 7/20 against 8/20 exactly 5 above.
    const b = [...question("o1", 2, 10), ...question("h1", 2, 10)].map((t, i) => (i < 7 ? { ...t, notes: { unverifiedQuotes: 1 } } : t));
    const p = [...question("o1", 2, 10), ...question("h1", 1, 10)].map((t, i) => (i < 8 ? { ...t, notes: { unverifiedQuotes: 1 } } : t));
    const { gates } = evaluatePrimaryGates({ base: b, pack: p, heldOut: new Set(["o1"]) });
    expect(gates[0]!.pass).toBe(true);
    expect(gates[2]!.pass).toBe(true);
  });

  it("refuses when the held-out questions regress even if the pooled rate holds", () => {
    const pack = [...question("o1", 5, 5), ...question("o2", 5, 5), ...question("h1", 2, 5), ...question("h2", 2, 5)];
    const { gates, ship } = evaluatePrimaryGates({ base, pack, heldOut });
    expect(gates[0]!.pass).toBe(true);
    expect(gates[1]!.pass).toBe(false);
    expect(ship).toBe(false);
  });

  it("refuses a pack that costs more than the bound", () => {
    const dear = { usage: { source: "provider" as const, value: { inputTokens: 40_000, outputTokens: 1_000, cachedInputTokens: 10_000 } } };
    const pack = [...question("o1", 4, 5, dear), ...question("o2", 4, 5, dear), ...question("h1", 4, 5, dear), ...question("h2", 4, 5, dear)];
    const { gates, ship } = evaluatePrimaryGates({ base, pack, heldOut });
    expect(gates.find((g) => g.name === "cost bound")!.pass).toBe(false);
    expect(ship).toBe(false);
  });

  it("refuses more unverified quotes, failures or latency than the margins allow", () => {
    const quotes = base.map((t, i) => (i < 4 ? { ...t, notes: { unverifiedQuotes: 1 } } : t));
    expect(evaluatePrimaryGates({ base, pack: quotes, heldOut }).gates[2]!.pass).toBe(false);
    const failed = base.map((t, i) => (i === 0 ? { ...t, success: false, failure: "provider-error" as const } : t));
    expect(evaluatePrimaryGates({ base, pack: failed, heldOut }).gates[3]!.pass).toBe(false);
    const slow = base.map((t) => ({ ...t, durationMs: 10_000 * (ASK_DEFAULT_GATES.p50Ratio + 0.01) }));
    expect(evaluatePrimaryGates({ base, pack: slow, heldOut }).gates[5]!.pass).toBe(false);
  });

  it("cannot ship on an empty held-out set", () => {
    const { gates, ship } = evaluatePrimaryGates({ base, pack: base, heldOut: new Set(["missing"]) });
    expect(gates[1]!.pass).toBe(false);
    expect(ship).toBe(false);
  });
});

describe("evaluateCompositeGates", () => {
  it("applies the same floor and cost bound to the routed production Ask", () => {
    const routing = [...question("a", 3, 5), ...question("b", 3, 5)];
    expect(evaluateCompositeGates({ routing, routingPack: routing }).pass).toBe(true);
    const worse = [...question("a", 2, 5), ...question("b", 3, 5)];
    const result = evaluateCompositeGates({ routing, routingPack: worse });
    expect(result.gates.map((g) => [g.name, g.pass])).toEqual([
      ["composite success floor", false],
      ["composite cost bound", true],
    ]);
  });
});

describe("coldTrialCost", () => {
  const round = (invocation: number, r: number, inputTokens: number, cachedInputTokens: number) => ({
    invocation,
    round: r,
    usage: { inputTokens, outputTokens: 0, cachedInputTokens },
  });

  it("finds the shared prefix as the smallest warm first-round read", () => {
    expect(sharedPrefixTokens([[round(1, 1, 5_000, 3_600), round(1, 2, 9_000, 8_000)], [round(1, 1, 12_000, 11_000)]])).toBe(3_600);
    expect(sharedPrefixTokens([[round(1, 1, 5_000, 0)]])).toBe(0);
  });

  it("reprices first-round cache hits beyond the prefix as misses, and nothing else", () => {
    const rounds = [round(1, 1, 11_000, 10_000), round(1, 2, 14_000, 13_000), round(2, 1, 11_000, 3_000)];
    const warm = (11_000 - 10_000 + 14_000 - 13_000 + 11_000 - 3_000) * 0.3 + (10_000 + 13_000 + 3_000) * 0.006;
    const extra = (10_000 - 3_600) * (0.3 - 0.006);
    expect(coldTrialCost(rounds, 3_600)).toBeCloseTo((warm + extra) / 1e6, 12);
    // With no prefix to keep, a cold trial reads every first-round token as a miss.
    expect(coldTrialCost([round(1, 1, 1_000, 1_000)], 0)).toBeCloseTo((1_000 * 0.3) / 1e6, 12);
  });
});

describe("traceTrialCosts", () => {
  const start = (caseId: string, trialIndex: number) => ({ kind: "trial-start", caseId, trialIndex }) as unknown as TraceEvent;
  const round = (invocation: number, r: number, inputTokens: number, cachedInputTokens: number) =>
    ({ kind: "round", invocation, round: r, usage: { inputTokens, outputTokens: 0, cachedInputTokens } }) as unknown as TraceEvent;

  it("takes the prefix over the whole run and prices each trial measured and cold", () => {
    const run = [
      [start("a", 0), round(1, 1, 5_000, 3_600)],
      [start("a", 1), round(1, 1, 11_000, 10_000), round(2, 1, 11_000, 9_000)],
      [round(1, 1, 1_000, 1_000)],
    ];
    const { prefix, trials } = traceTrialCosts(run);
    expect(prefix).toBe(3_600);
    // A trace with no start event cannot be attributed to a question.
    expect(trials.map((t) => `${t.caseId}#${t.trialIndex}`)).toEqual(["a#0", "a#1"]);
    const rounds = [
      { invocation: 1, round: 1, usage: { inputTokens: 11_000, outputTokens: 0, cachedInputTokens: 10_000 } },
      { invocation: 2, round: 1, usage: { inputTokens: 11_000, outputTokens: 0, cachedInputTokens: 9_000 } },
    ];
    expect(trials[1]!.measured).toBeCloseTo(coldTrialCost(rounds, Infinity), 12);
    // The fallback's first round is a first round too, so both invocations are repriced.
    expect(trials[1]!.cold).toBeCloseTo(coldTrialCost(rounds, 3_600), 12);
    expect(trials[1]!.cold).toBeGreaterThan(trials[1]!.measured);
  });
});
