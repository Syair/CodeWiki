/**
 * Scoring for Review's candidate discovery (ADR-0072, `scripts/bench-review.ts`).
 * It is its own scorer: the diff-refresh scorer (`impact-eval.ts`) judges which
 * Pages a change affects, and stays as it is.
 *
 * A gold location is a place a confirmed missed change had to adapt. One that
 * lies inside a declaration the diff itself changed is reported but not
 * counted: discovery lists only untouched units, and the diff already shows
 * that declaration. Matching is by path and bare symbol name; a hit in the
 * same file under another symbol is never an exact hit.
 */

import type { CandidateSource, ChangedFile, ReviewCandidate } from "@/lib/review/types";

export type ReviewGoldLocation = { path: string; symbol: string | null };
export type ReviewGoldCase = { id: string; locations: ReviewGoldLocation[] };

export type LocationScore = {
  location: ReviewGoldLocation;
  inDiff: boolean;
  /** 1-based position in the candidate list; null when no candidate names it. */
  rank: number | null;
  sources: CandidateSource[];
};

export type ReviewCaseScore = {
  id: string;
  arm: string;
  candidates: number;
  locations: LocationScore[];
  /** Gold locations outside the diff: the denominator. */
  countable: number;
  found: number;
  foundAtK: number;
  k: number;
};

const bare = (s: string) => (s.includes(".") ? s.slice(s.lastIndexOf(".") + 1) : s);

/** Whether the diff changed this location's declaration, by the rule discovery uses. */
export function inDiff(location: ReviewGoldLocation, changes: readonly ChangedFile[]): boolean {
  const change = changes.find((c) => c.path === location.path || c.oldPath === location.path);
  if (!change) return false;
  if (!change.symbols || !location.symbol) return true;
  const names = new Set([...change.symbols.changed, ...change.symbols.added, ...change.symbols.removed]);
  return names.has(location.symbol) || names.has(bare(location.symbol));
}

export function scoreDiscovery(
  arm: string,
  discovery: { changes: readonly ChangedFile[]; candidates: readonly ReviewCandidate[] },
  gold: ReviewGoldCase,
  k = 10,
): ReviewCaseScore {
  const locations = gold.locations.map((location): LocationScore => {
    const index = discovery.candidates.findIndex(
      (c) =>
        c.unit.path === location.path &&
        (location.symbol === null ? c.unit.symbol === null : c.unit.symbol !== null && bare(c.unit.symbol) === bare(location.symbol)),
    );
    return {
      location,
      inDiff: inDiff(location, discovery.changes),
      rank: index < 0 ? null : index + 1,
      sources: index < 0 ? [] : discovery.candidates[index].sources,
    };
  });
  const counted = locations.filter((l) => !l.inDiff);
  return {
    id: gold.id,
    arm,
    candidates: discovery.candidates.length,
    locations,
    countable: counted.length,
    found: counted.filter((l) => l.rank !== null).length,
    foundAtK: counted.filter((l) => l.rank !== null && l.rank <= k).length,
    k,
  };
}

export type ArmSummary = {
  arm: string;
  cases: number;
  countable: number;
  found: number;
  foundAtK: number;
  k: number;
  candidates: { min: number; median: number; max: number };
};

export function summarizeArm(scores: readonly ReviewCaseScore[]): ArmSummary {
  const lengths = scores.map((s) => s.candidates).sort((a, b) => a - b);
  const mid = lengths.length ? (lengths.length % 2 ? lengths[(lengths.length - 1) / 2] : (lengths[lengths.length / 2 - 1] + lengths[lengths.length / 2]) / 2) : 0;
  return {
    arm: scores[0]?.arm ?? "",
    cases: scores.length,
    countable: scores.reduce((n, s) => n + s.countable, 0),
    found: scores.reduce((n, s) => n + s.found, 0),
    foundAtK: scores.reduce((n, s) => n + s.foundAtK, 0),
    k: scores[0]?.k ?? 10,
    candidates: { min: lengths[0] ?? 0, median: mid, max: lengths.at(-1) ?? 0 },
  };
}

export type PairedCase = { id: string; foundDelta: number; foundAtKDelta: number; candidatesDelta: number };

/**
 * Case-by-case difference `treatment − control`, matched by case id. A case
 * is one independent unit: repeating it does not add samples.
 */
export function pairArms(treatment: readonly ReviewCaseScore[], control: readonly ReviewCaseScore[]): PairedCase[] {
  return treatment.flatMap((t) => {
    const c = control.find((s) => s.id === t.id);
    return c ? [{ id: t.id, foundDelta: t.found - c.found, foundAtKDelta: t.foundAtK - c.foundAtK, candidatesDelta: t.candidates - c.candidates }] : [];
  });
}
