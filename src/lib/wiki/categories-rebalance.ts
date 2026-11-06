/**
 * Category-tier rebalance matching (ADR-0032, slice 2c) — the pure, id-preserving
 * half of Consolidation's ownership of the Category tier. When the top-level Page set
 * changes, the rollup is re-run over every root and current direct Category child,
 * and the fresh grouping is matched back to the existing Category
 * pages by Page-membership overlap, so a Category that persists keeps its
 * immutable `id` (and inbound links) instead of being torn down and rebuilt —
 * the same overlap match Refresh Areas uses one tier down (ADR-0030).
 */

import { matchByOverlap } from "./text-match";

/** An existing Category page and the Page ids currently filed under it. */
export type ExistingCategory = { id: string; pageIds: readonly string[] };

/** A freshly proposed Category (Page ids it should group). */
export type ProposedGrouping = { pageIds: readonly string[] };

export type CategoryMatch = {
  /** For each proposed grouping (by index): the existing Category id it should
   *  reuse, or null when it is genuinely new. */
  matches: (string | null)[];
  /** Existing Category ids no proposed grouping claimed — dissolve these. */
  dissolved: string[];
};

/**
 * Match proposed groupings to existing Categories by Page-membership overlap,
 * greedily best-first, each existing Category claimed at most once. A proposed
 * grouping that overlaps no existing Category is new (`null`); an existing
 * Category that nothing claims is dissolved. Deterministic: ties break on the
 * existing Category's id, then the proposed grouping's index, so the same
 * inputs always yield the same plan.
 */
export function matchCategories(
  existing: readonly ExistingCategory[],
  proposed: readonly ProposedGrouping[],
): CategoryMatch {
  const { matches, unclaimed } = matchByOverlap(
    existing.map((category) => ({ id: category.id, members: category.pageIds })),
    proposed.map((grouping) => grouping.pageIds),
  );
  return {
    matches: matches.map((ei) => (ei === null ? null : existing[ei].id)),
    dissolved: unclaimed.map((ei) => existing[ei].id),
  };
}
