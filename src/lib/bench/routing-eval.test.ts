import { describe, expect, it } from "vitest";
import type { QaTrialRecord } from "./ask-default-eval";
import { evaluateRoutingGates } from "./routing-eval";

function trials(k: number, n: number, over: Partial<QaTrialRecord> = {}): QaTrialRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    caseId: `q${Math.floor(i / 5)}`,
    trialIndex: i % 5,
    durationMs: 10_000,
    success: i < k,
    scores: { recall: 1, precision: 1, f1: 1 },
    usage: { source: "provider", value: { inputTokens: 20_000, outputTokens: 1_000, cachedInputTokens: 10_000 } },
    failure: null,
    notes: { unverifiedQuotes: 0 },
    ...over,
  }));
}

const verdict = (r: ReturnType<typeof evaluateRoutingGates>) => Object.fromEntries(r.gates.map((g) => [g.name, g.pass]));

describe("evaluateRoutingGates", () => {
  it("keeps routing that holds the floor and is cheaper cold", () => {
    const r = evaluateRoutingGates({ fallback: trials(10, 20), routed: trials(9, 20), coldCost: { fallback: 0.005, routed: 0.0045 } });
    expect(verdict(r)).toEqual({ "success floor": true, "unverified quotes": true, "cheaper or faster": true });
    expect(r.keep).toBe(true);
  });

  it("keeps routing that costs the same but answers sooner", () => {
    const r = evaluateRoutingGates({
      fallback: trials(10, 20),
      routed: trials(10, 20, { durationMs: 8_000 }),
      coldCost: { fallback: 0.005, routed: 0.005 },
    });
    expect(r.keep).toBe(true);
  });

  it("turns routing off when it holds the floor but buys neither cost nor latency", () => {
    const r = evaluateRoutingGates({
      fallback: trials(10, 20),
      routed: trials(12, 20, { durationMs: 8_500 }),
      coldCost: { fallback: 0.005, routed: 0.00451 },
    });
    expect(verdict(r)["cheaper or faster"]).toBe(false);
    expect(r.keep).toBe(false);
  });

  it("fails the floor beyond 5 points, however cheap", () => {
    const r = evaluateRoutingGates({ fallback: trials(12, 20), routed: trials(10, 20), coldCost: { fallback: 0.005, routed: 0.001 } });
    expect(verdict(r)["success floor"]).toBe(false);
    expect(r.keep).toBe(false);
  });

  it("fails when routed turns carry unverified quotes more often", () => {
    const routed = trials(10, 20);
    routed[0] = { ...routed[0]!, notes: { unverifiedQuotes: 1 } };
    const r = evaluateRoutingGates({ fallback: trials(10, 20), routed, coldCost: { fallback: 0.005, routed: 0.001 } });
    expect(verdict(r)["unverified quotes"]).toBe(false);
  });
});
