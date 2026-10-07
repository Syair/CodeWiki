/**
 * Turning repeated trials into distributions (COD-205).
 *
 * A single trial of a stochastic Agent says nothing. The unit of measurement
 * is the distribution over N repeats, and the p95 usually carries more signal
 * than the median: it is where the pathological runs live — the one that spent
 * 19 rounds re-searching is the case worth studying, and a best-of-N summary
 * would hide it.
 *
 * Pure functions only. No clock, no IO.
 */

import type {
  BenchFailureCategory,
  BenchFingerprint,
  BenchScores,
  BenchTrial,
  CaseAggregate,
  Distribution,
  Observed,
  RunAggregate,
} from "./types";

/**
 * Nearest-rank percentile: the value at `floor(p · n)`, clamped to the last
 * index so `p = 1` stays in range.
 *
 * No interpolation. With n = 5 an interpolated median would report a latency
 * no run actually had, and the whole point of these numbers is that a reader
 * can go find the trial they came from.
 */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

export function distribution(values: readonly number[]): Distribution {
  if (values.length === 0) {
    throw new Error(
      "distribution: empty sample — the caller must choose between `unavailable` and omission",
    );
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), mean };
}

/**
 * Lift a per-trial {@link Observed} metric into an observed distribution.
 *
 * Two rules, and both are about not fabricating parity between transports:
 *
 *   - **One unavailable sample makes the whole distribution unavailable.**
 *     Aggregating the observable subset would mix a CLI run's silence into an
 *     API run's real numbers and present the result as measured.
 *   - **Provenance degrades to the weakest contributor.** One estimated sample
 *     makes the distribution estimated, because that is what it is.
 */
export function observedDistribution(
  samples: readonly Observed<number>[],
): Observed<Distribution> {
  if (samples.length === 0) return { source: "unavailable" };

  const values: number[] = [];
  let estimated = false;
  for (const sample of samples) {
    if (sample.source === "unavailable") return { source: "unavailable" };
    if (sample.source === "estimated") estimated = true;
    values.push(sample.value);
  }

  return {
    source: estimated ? "estimated" : "provider",
    value: distribution(values),
  };
}

/** Project one usage field, carrying the record's provenance with it. */
function usageField(
  trial: BenchTrial,
  field: "inputTokens" | "outputTokens",
): Observed<number> {
  return trial.usage.source === "unavailable"
    ? { source: "unavailable" }
    : { source: trial.usage.source, value: trial.usage.value[field] };
}

/** Project one read-path retrieval field, carrying its provenance. */
function retrievalField(
  trial: BenchTrial,
  field: "recallAt5" | "reciprocalRank",
): Observed<number> {
  return trial.toolRetrieval.source === "unavailable"
    ? { source: "unavailable" }
    : { source: trial.toolRetrieval.source, value: trial.toolRetrieval.value[field] };
}

/**
 * Aggregate every trial of one case.
 *
 * A failed trial still counts in `n` and in `successRate` — dropping it would
 * quietly turn a flaky case into a reliable one, which is the single most
 * flattering lie a benchmark can tell. Only the score distributions skip
 * failures, and only because a run that produced no output has nothing to
 * score; `scores` is null when that was every trial.
 */
export function aggregateCase(trials: readonly BenchTrial[]): CaseAggregate {
  if (trials.length === 0) {
    throw new Error("aggregateCase: empty trial list — a case with no trials has no result");
  }

  const scored: BenchScores[] = trials.flatMap((t) => (t.scores ? [t.scores] : []));

  const failures: Partial<Record<BenchFailureCategory, number>> = {};
  for (const trial of trials) {
    if (trial.failure === null) continue;
    failures[trial.failure] = (failures[trial.failure] ?? 0) + 1;
  }

  return {
    caseId: trials[0].caseId,
    workflow: trials[0].workflow,
    n: trials.length,
    successRate: trials.filter((t) => t.success).length / trials.length,
    scores: scored.length
      ? {
          recall: distribution(scored.map((s) => s.recall)),
          precision: distribution(scored.map((s) => s.precision)),
          f1: distribution(scored.map((s) => s.f1)),
        }
      : null,
    efficiency: {
      // Latency is the one efficiency metric every transport can observe, so
      // it is a plain distribution rather than an Observed one.
      durationMs: distribution(trials.map((t) => t.durationMs)),
      apiRounds: observedDistribution(trials.map((t) => t.telemetry.apiRounds)),
      inputTokens: observedDistribution(trials.map((t) => usageField(t, "inputTokens"))),
      outputTokens: observedDistribution(trials.map((t) => usageField(t, "outputTokens"))),
    },
    retrieval: {
      recallAt5: observedDistribution(trials.map((t) => retrievalField(t, "recallAt5"))),
      reciprocalRank: observedDistribution(trials.map((t) => retrievalField(t, "reciprocalRank"))),
    },
    failures,
  };
}

/**
 * Group trials by case and aggregate each.
 *
 * Grouping is by first appearance (a `Map` preserves insertion order), which
 * is manifest order when the runner walks cases in manifest order — so two
 * reports of the same case set line up row by row.
 */
export function aggregateRun(
  runId: string,
  fingerprint: BenchFingerprint,
  trials: readonly BenchTrial[],
): RunAggregate {
  const groups = new Map<string, BenchTrial[]>();
  for (const trial of trials) {
    const group = groups.get(trial.caseId);
    if (group) group.push(trial);
    else groups.set(trial.caseId, [trial]);
  }

  return {
    runId,
    fingerprint,
    cases: [...groups.values()].map(aggregateCase),
  };
}
