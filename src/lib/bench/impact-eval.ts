/**
 * Scoring for the diff-refresh impact replay (COD-210, `scripts/bench-impact.ts`):
 * one plan against one case's gold, and the policy's rows pooled across cases.
 * ADR-0068's choice of default rests on these numbers, so the rules live here,
 * under test, rather than inline in the script.
 *
 * Gold names Pages by slug, at the case's pinned `before` revision, where a
 * slug cannot drift; a gold slug that names no Page there is an authoring
 * error, refused before anything is scored ({@link missingGold}).
 */

import type { ImpactPlan } from "@/lib/drift/impact";

export type ImpactGold = { affected: readonly string[]; unaffected: readonly string[] };

export type ImpactScore = {
  policy: string;
  selected: string[];
  /** Selected Pages gold calls affected. */
  truePositives: string[];
  falseNegatives: string[];
  falsePositives: string[];
  /** Selected or reviewed Pages gold does not label, kept out of precision. */
  unlabeled: string[];
  revalidated: string[];
  /** Pages listed for review, and the gold-affected Pages neither refreshed nor listed. */
  reviewed: string[];
  unsurfaced: string[];
  recall: number;
  precision: number | null;
  agentCalls: number;
  inputTokens: number;
  fallback: string | null;
};

/**
 * Score one plan against gold. Only a refreshed Page counts toward recall:
 * a revalidated or reviewed Page that gold says is affected is a false
 * negative. `unsurfaced` is the stricter miss, a Page the plan did not even
 * put in front of a person. With nothing affected, recall is 1; with no
 * labeled Page selected, precision is undefined (null).
 */
export function scorePlan(label: string, plan: ImpactPlan, gold: ImpactGold): ImpactScore {
  const selected = plan.selected.map((page) => page.slug);
  const reviewed = plan.review.map((page) => page.slug);
  const chosen = new Set(selected);
  const surfaced = new Set([...selected, ...reviewed]);
  const affected = new Set(gold.affected);
  const unaffected = new Set(gold.unaffected);
  const truePositives = selected.filter((slug) => affected.has(slug));
  const falsePositives = selected.filter((slug) => unaffected.has(slug));
  const labeled = truePositives.length + falsePositives.length;
  return {
    policy: label,
    selected,
    truePositives,
    falseNegatives: gold.affected.filter((slug) => !chosen.has(slug)),
    falsePositives,
    unlabeled: [...selected, ...reviewed].filter((slug) => !affected.has(slug) && !unaffected.has(slug)),
    revalidated: plan.revalidate.map((page) => page.slug),
    reviewed,
    unsurfaced: gold.affected.filter((slug) => !surfaced.has(slug)),
    recall: gold.affected.length ? truePositives.length / gold.affected.length : 1,
    precision: labeled ? truePositives.length / labeled : null,
    agentCalls: plan.estimate.agentCalls,
    inputTokens: plan.estimate.inputTokens,
    fallback: plan.fallback,
  };
}

export type PooledScore = {
  affected: number;
  truePositives: number;
  falseNegatives: number;
  falsePositives: number;
  /** Over every case's gold-affected Pages; null when gold names none. */
  refreshRecall: number | null;
  surfacedRecall: number | null;
  /** Over labeled selections; null when none was labeled. */
  precision: number | null;
  unlabeled: number;
  refreshed: number;
  /** What the plans estimate a Refresh would spend Agent calls on: the cost basis. */
  agentCalls: number;
  revalidated: number;
  reviewed: number;
  fallbacks: number;
};

/** One policy's scores pooled over every case: counts summed, ratios over the sums. */
export function poolScores(scores: readonly ImpactScore[]): PooledScore {
  const sum = (count: (score: ImpactScore) => number) => scores.reduce((total, score) => total + count(score), 0);
  const truePositives = sum((s) => s.truePositives.length);
  const falseNegatives = sum((s) => s.falseNegatives.length);
  const falsePositives = sum((s) => s.falsePositives.length);
  const affected = truePositives + falseNegatives;
  const ratio = (n: number, d: number) => (d ? n / d : null);
  return {
    affected,
    truePositives,
    falseNegatives,
    falsePositives,
    refreshRecall: ratio(truePositives, affected),
    surfacedRecall: ratio(affected - sum((s) => s.unsurfaced.length), affected),
    precision: ratio(truePositives, truePositives + falsePositives),
    unlabeled: sum((s) => s.unlabeled.length),
    refreshed: sum((s) => s.selected.length),
    agentCalls: sum((s) => s.agentCalls),
    revalidated: sum((s) => s.revalidated.length),
    reviewed: sum((s) => s.reviewed.length),
    fallbacks: scores.filter((s) => s.fallback).length,
  };
}

/** The gold slugs, affected or unaffected, that name no Page in `slugs`, sorted. */
export function missingGold(gold: ImpactGold, slugs: ReadonlySet<string>): string[] {
  return [...new Set([...gold.affected, ...gold.unaffected])].filter((slug) => !slugs.has(slug)).sort();
}
