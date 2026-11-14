/**
 * Whether Ask routing (ADR-0069) stays on by default (COD-215,
 * `scripts/analyze-routing.ts --compare`). The gates were declared before any
 * run (`bench/experiments/cod-215-routing-held-out.md`, "Pre-registration"),
 * so they live here as constants under test.
 *
 * ADR-0069's case was a configuration that holds the quality floor while
 * being cheaper or faster. So routing stays only if, on the questions it
 * takes, it holds the floor and buys one of the two, with cost priced as a
 * first ask (`coldTrialCost`), since repeated trials read a pack from the
 * provider's cache.
 */

import { floorGate, summarizeArm, type Gate, type QaTrialRecord } from "./ask-default-eval";

export const ROUTING_KEEP_GATES = Object.freeze({
  /** Routed success may fall at most this far below always-fallback's on the same questions. */
  successFloorPts: 5,
  /** Cold mean cost per routed question at most this multiple of always-fallback's. */
  coldCostRatio: 0.9,
  /** Or median latency at most this multiple of always-fallback's. */
  p50Ratio: 0.8,
});

const EPSILON = 1e-9;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

export function evaluateRoutingGates(input: {
  /** Always-fallback's trials on the questions routing took. */
  fallback: readonly QaTrialRecord[];
  /** The routed run's trials on the same questions. */
  routed: readonly QaTrialRecord[];
  /** Mean cold cost per trial of each, from the runs' traces. */
  coldCost: { fallback: number; routed: number };
}): { gates: Gate[]; keep: boolean } {
  const g = ROUTING_KEEP_GATES;
  const fallback = summarizeArm(input.fallback);
  const routed = summarizeArm(input.routed);
  const costBound = input.coldCost.fallback * g.coldCostRatio;
  const p50Bound = fallback.p50Ms * g.p50Ratio;
  const cheaper = input.coldCost.routed <= costBound + EPSILON;
  const faster = routed.p50Ms <= p50Bound + EPSILON;
  const gates: Gate[] = [
    floorGate("success floor", fallback, routed, g.successFloorPts),
    {
      name: "unverified quotes",
      pass: routed.unverified <= fallback.unverified + EPSILON,
      detail: `${pct(routed.unverified)} against ${pct(fallback.unverified)} (may be no more frequent)`,
    },
    {
      name: "cheaper or faster",
      pass: cheaper || faster,
      detail:
        `cold cost $${input.coldCost.routed.toFixed(5)} against $${input.coldCost.fallback.toFixed(5)} ` +
        `(bound $${costBound.toFixed(5)}, ${cheaper ? "met" : "not met"}); ` +
        `p50 ${(routed.p50Ms / 1000).toFixed(1)} s against ${(fallback.p50Ms / 1000).toFixed(1)} s ` +
        `(bound ${(p50Bound / 1000).toFixed(1)} s, ${faster ? "met" : "not met"})`,
    },
  ];
  return { gates, keep: gates.every((gate) => gate.pass) };
}
