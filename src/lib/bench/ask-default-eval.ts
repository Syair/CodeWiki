/**
 * The decision whether the hybrid 8k EvidencePack becomes Ask's default for
 * the frozen configuration (COD-214, `scripts/analyze-ask-default.ts`). The
 * gates were declared before any run (`bench/experiments/cod-214-ask-pack-default.md`,
 * "Pre-registration"), so they live here as constants under test, and the
 * script only prints what these functions decide.
 *
 * The trial is the unit of the pooled rates, but not of the uncertainty: the
 * trials of one question are correlated (COD-208's *Variance*), so the
 * interval resamples questions, keeping each question's trials together and
 * pairing the arms on the same questions.
 */

import { costOf, mean, percentile, TOKEN_PRICES } from "./stats";
import type { TraceEvent } from "./trace";
import type { BenchTrial } from "./types";

export type QaTrialRecord = Pick<
  BenchTrial,
  "caseId" | "trialIndex" | "durationMs" | "success" | "scores" | "usage" | "failure" | "notes"
>;

/**
 * Every arm is priced as the frozen configuration's model: the study asks
 * what the frozen configuration costs, and its routed arm runs the same model
 * with thinking off.
 */
const PRICE = TOKEN_PRICES["deepseek-v4-flash"]!;

/** One trial's provider cost; null when the provider reported no usage. */
export function trialCost(trial: Pick<QaTrialRecord, "usage">): number | null {
  return trial.usage.source === "unavailable" ? null : costOf(trial.usage.value, PRICE);
}

export type ArmSummary = {
  n: number;
  /** Trials that scored a success. */
  successes: number;
  success: number;
  /** Mean recall over trials; a trial with no scores counts 0. */
  recall: number;
  /** Trials whose answer cited nothing outside required ∪ acceptable. */
  strictPrecision: number;
  /** Trials with at least one quote that did not verify. */
  unverified: number;
  /** Trials that produced no answer at all. */
  failed: number;
  p50Ms: number;
  meanMs: number;
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  meanCost: number;
  totalCost: number;
};

export function summarizeArm(trials: readonly QaTrialRecord[]): ArmSummary {
  const usage = trials.flatMap((t) => (t.usage.source === "unavailable" ? [] : [t.usage.value]));
  const costs = trials.map(trialCost).filter((c): c is number => c !== null);
  const successes = trials.filter((t) => t.success).length;
  return {
    n: trials.length,
    successes,
    success: trials.length ? successes / trials.length : NaN,
    recall: mean(trials.map((t) => t.scores?.recall ?? 0)),
    strictPrecision: mean(trials.map((t) => ((t.scores?.precision ?? 0) === 1 ? 1 : 0))),
    unverified: mean(trials.map((t) => ((t.notes.unverifiedQuotes ?? 0) > 0 ? 1 : 0))),
    failed: trials.filter((t) => t.failure !== null).length,
    p50Ms: percentile(trials.map((t) => t.durationMs), 0.5),
    meanMs: mean(trials.map((t) => t.durationMs)),
    input: mean(usage.map((u) => u.inputTokens)),
    cached: mean(usage.map((u) => u.cachedInputTokens ?? 0)),
    output: mean(usage.map((u) => u.outputTokens)),
    reasoning: mean(usage.map((u) => u.reasoningTokens ?? 0)),
    meanCost: mean(costs),
    totalCost: costs.reduce((a, b) => a + b, 0),
  };
}

/** A small seeded generator (mulberry32), so an interval reproduces exactly. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type PairedDifference = {
  /** Questions both arms ran, the unit the interval resamples. */
  questions: number;
  /** Treatment success minus base success, pooled over trials. */
  diff: number;
  lo: number;
  hi: number;
};

/**
 * The success difference (treatment − base) with a paired cluster-bootstrap
 * percentile interval: each replicate draws questions with replacement and
 * pools both arms' trials on the drawn questions. Only questions both arms
 * ran count, so a question missing from one arm cannot tilt the difference.
 */
export function pairedSuccessDifference(
  base: readonly QaTrialRecord[],
  treatment: readonly QaTrialRecord[],
  options: { reps?: number; seed?: number; level?: number } = {},
): PairedDifference {
  const { reps = 10_000, seed = 214, level = 0.95 } = options;
  const tally = (trials: readonly QaTrialRecord[]) => {
    const byCase = new Map<string, { s: number; n: number }>();
    for (const t of trials) {
      const cell = byCase.get(t.caseId) ?? { s: 0, n: 0 };
      cell.s += t.success ? 1 : 0;
      cell.n += 1;
      byCase.set(t.caseId, cell);
    }
    return byCase;
  };
  const b = tally(base);
  const t = tally(treatment);
  const ids = [...b.keys()].filter((id) => t.has(id)).sort();
  const diffOf = (sample: readonly string[]) => {
    let bs = 0, bn = 0, ts = 0, tn = 0;
    for (const id of sample) {
      bs += b.get(id)!.s; bn += b.get(id)!.n;
      ts += t.get(id)!.s; tn += t.get(id)!.n;
    }
    return ts / tn - bs / bn;
  };
  if (!ids.length) return { questions: 0, diff: NaN, lo: NaN, hi: NaN };
  const random = seeded(seed);
  const draws: number[] = [];
  for (let r = 0; r < reps; r += 1) {
    const sample = ids.map(() => ids[Math.floor(random() * ids.length)]!);
    draws.push(diffOf(sample));
  }
  draws.sort((x, y) => x - y);
  const tail = (1 - level) / 2;
  const at = (q: number) => draws[Math.min(draws.length - 1, Math.max(0, Math.floor(q * draws.length)))]!;
  return { questions: ids.length, diff: diffOf(ids), lo: at(tail), hi: at(1 - tail) };
}

/**
 * Fisher's exact test, two-sided, on pooled trials (a/n against b/m). It
 * treats trials as independent, which they are not, so it is reported only
 * beside COD-208's numbers, never as the decision.
 */
export function fisherTwoSided(a: number, n: number, b: number, m: number): number {
  const logFact = (k: number) => {
    let s = 0;
    for (let i = 2; i <= k; i += 1) s += Math.log(i);
    return s;
  };
  const successes = a + b;
  const failures = n + m - successes;
  const total = n + m;
  const logP = (x: number) =>
    logFact(successes) + logFact(failures) + logFact(n) + logFact(m) -
    logFact(x) - logFact(n - x) - logFact(successes - x) - logFact(m - successes + x) - logFact(total);
  const observed = logP(a);
  let p = 0;
  for (let x = Math.max(0, successes - m); x <= Math.min(n, successes); x += 1) {
    const lp = logP(x);
    if (lp <= observed + 1e-9) p += Math.exp(lp);
  }
  return Math.min(1, p);
}

/**
 * The pre-declared gates (COD-214's pre-registration). The pack ships as the
 * frozen configuration's default only if every primary gate holds; the
 * composite gates hold the routed production Ask (ADR-0069) to the same floor.
 * Points are percentage points of trials; ratios are against the base arm.
 */
export const ASK_DEFAULT_GATES = Object.freeze({
  /** Overall success may fall at most this far below the base arm's. */
  successFloorPts: 5,
  /** The same floor on the held-out questions alone. */
  heldOutFloorPts: 5,
  /** Unverified-quote trials may exceed the base arm's by at most this much. */
  unverifiedMarginPts: 5,
  /** Trials with no answer may exceed the base arm's by at most this much. */
  failedMarginPts: 2,
  /** Mean cost per question at most this multiple of the base arm's. */
  costRatio: 1.1,
  /** Median latency at most this multiple of the base arm's. */
  p50Ratio: 1.2,
});

export type Gate = { name: string; pass: boolean; detail: string };

/**
 * A rate exactly on a declared boundary passes ("no more than 5 points
 * below"), but 0.2 − 0.05 is 0.15000000000000002 in floating point.
 */
const EPSILON = 1e-9;

const pts = (x: number) => `${(100 * x).toFixed(1)}%`;

export function floorGate(name: string, base: ArmSummary, treatment: ArmSummary, floorPts: number): Gate {
  const floor = base.success - floorPts / 100;
  return {
    name,
    pass: treatment.success - base.success >= -floorPts / 100 - EPSILON,
    detail: `${pts(treatment.success)} against ${pts(base.success)} (floor ${pts(floor)})`,
  };
}

function costGate(name: string, base: ArmSummary, treatment: ArmSummary, ratio: number): Gate {
  const bound = base.meanCost * ratio;
  return {
    name,
    pass: treatment.meanCost <= bound + EPSILON,
    detail: `$${treatment.meanCost.toFixed(5)} against $${base.meanCost.toFixed(5)} (bound $${bound.toFixed(5)})`,
  };
}

/** The primary decision: the pack arm against the frozen configuration as it runs today. */
export function evaluatePrimaryGates(input: {
  base: readonly QaTrialRecord[];
  pack: readonly QaTrialRecord[];
  heldOut: ReadonlySet<string>;
}): { gates: Gate[]; ship: boolean } {
  const g = ASK_DEFAULT_GATES;
  const base = summarizeArm(input.base);
  const pack = summarizeArm(input.pack);
  const heldBase = summarizeArm(input.base.filter((t) => input.heldOut.has(t.caseId)));
  const heldPack = summarizeArm(input.pack.filter((t) => input.heldOut.has(t.caseId)));
  const latencyBound = base.p50Ms * g.p50Ratio;
  const gates: Gate[] = [
    floorGate("success floor, all questions", base, pack, g.successFloorPts),
    floorGate("success floor, held-out questions", heldBase, heldPack, g.heldOutFloorPts),
    {
      name: "unverified quotes",
      pass: pack.unverified - base.unverified <= g.unverifiedMarginPts / 100 + EPSILON,
      detail: `${pts(pack.unverified)} against ${pts(base.unverified)} (margin ${g.unverifiedMarginPts} points)`,
    },
    {
      name: "failed trials",
      pass: pack.failed / pack.n - base.failed / base.n <= g.failedMarginPts / 100 + EPSILON,
      detail: `${pack.failed}/${pack.n} against ${base.failed}/${base.n} (margin ${g.failedMarginPts} points)`,
    },
    costGate("cost bound", base, pack, g.costRatio),
    {
      name: "latency bound",
      pass: pack.p50Ms <= latencyBound,
      detail: `p50 ${(pack.p50Ms / 1000).toFixed(1)} s against ${(base.p50Ms / 1000).toFixed(1)} s (bound ${(latencyBound / 1000).toFixed(1)} s)`,
    },
  ];
  // An arm with no trials cannot pass: its success is NaN, and no floor holds for NaN.
  return { gates, ship: gates.every((gate) => gate.pass) };
}

/**
 * The composite: the routed production Ask with the pack as default, against
 * the routed production Ask today. Routing already reads the pack, so this
 * guards the one place the two decisions meet.
 */
export function evaluateCompositeGates(input: {
  routing: readonly QaTrialRecord[];
  routingPack: readonly QaTrialRecord[];
}): { gates: Gate[]; pass: boolean } {
  const g = ASK_DEFAULT_GATES;
  const routing = summarizeArm(input.routing);
  const routingPack = summarizeArm(input.routingPack);
  const gates = [
    floorGate("composite success floor", routing, routingPack, g.successFloorPts),
    costGate("composite cost bound", routing, routingPack, g.costRatio),
  ];
  return { gates, pass: gates.every((gate) => gate.pass) };
}

/** One provider round as a trace records it (COD-209). */
export type TraceRound = {
  invocation: number;
  round: number;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
};

/**
 * The prompt prefix every question shares (instructions and Page catalog):
 * the fewest cached input tokens any invocation's first round read, across
 * an arm's trials. A first round reads that much from the provider's cache
 * however new the question is.
 */
export function sharedPrefixTokens(trials: readonly (readonly TraceRound[])[]): number {
  const cached = trials.flatMap((rounds) =>
    rounds.filter((r) => r.round === 1).map((r) => r.usage.cachedInputTokens ?? 0),
  );
  const warm = cached.filter((c) => c > 0);
  return warm.length ? Math.min(...warm) : 0;
}

/**
 * A trial's cost had its question never been asked before. The benchmark
 * sends each question's prompt once per trial, and concurrent arms send the
 * same pack, so a first round reads most of a question-specific prompt from
 * the provider's cache, which a question asked once in the app would not.
 * This prices every first round's cached tokens beyond the shared prefix as
 * misses. Later rounds re-send what the first round sent, and stay cached.
 */
export function coldTrialCost(rounds: readonly TraceRound[], prefixTokens: number): number {
  let cost = 0;
  for (const { round, usage } of rounds) {
    const cached = usage.cachedInputTokens ?? 0;
    const asMisses = round === 1 ? Math.max(0, cached - prefixTokens) : 0;
    cost += costOf({ ...usage, cachedInputTokens: cached - asMisses }, PRICE);
  }
  return cost;
}

export type TrialCosts = { caseId: string; trialIndex: number; measured: number; cold: number };

/**
 * Each traced trial's cost as measured and cold, the shared prefix taken over
 * the whole run. A trial whose trace has no start event is left out.
 */
export function traceTrialCosts(trials: readonly (readonly TraceEvent[])[]): { prefix: number; trials: TrialCosts[] } {
  const parsed = trials.flatMap((events) => {
    const start = events.find((e) => e.kind === "trial-start");
    if (!start) return [];
    const rounds = events.flatMap((e): TraceRound[] =>
      e.kind === "round" && e.usage ? [{ invocation: e.invocation, round: e.round, usage: e.usage }] : [],
    );
    return [{ caseId: start.caseId, trialIndex: start.trialIndex, rounds }];
  });
  const prefix = sharedPrefixTokens(parsed.map((t) => t.rounds));
  return {
    prefix,
    trials: parsed.map(({ caseId, trialIndex, rounds }) => ({
      caseId,
      trialIndex,
      measured: coldTrialCost(rounds, Infinity),
      cold: coldTrialCost(rounds, prefix),
    })),
  };
}
