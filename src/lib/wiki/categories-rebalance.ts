/**
 * Category-tier rebalance matching (ADR-0032, slice 2c) — the pure, id-preserving
 * half of Consolidation's ownership of the Category tier. When the top-level Page set
 * changes, the rollup is re-run over every root and current direct Category child,
 * and the fresh grouping is matched back to the existing Category
 * pages by Page-membership overlap, so a Category that persists keeps its
 * immutable `id` (and inbound links) instead of being torn down and rebuilt —
 * the same overlap-match trick Refresh Areas uses one tier down (ADR-0030).
 */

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

/** Jaccard overlap of two Area-id sets: |A∩B| / |A∪B|. */
function overlap(a: ReadonlySet<string>, b: readonly string[]): number {
  if (a.size === 0 && b.length === 0) return 0;
  let inter = 0;
  const bSet = new Set(b);
  for (const x of a) if (bSet.has(x)) inter++;
  const union = a.size + bSet.size - inter;
  return union === 0 ? 0 : inter / union;
}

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
  const existingSets = existing.map((e) => ({ id: e.id, set: new Set(e.pageIds) }));

  // All (proposed, existing) pairs with positive overlap, ranked.
  const pairs: { pi: number; ei: number; score: number }[] = [];
  proposed.forEach((p, pi) => {
    existingSets.forEach((e, ei) => {
      const score = overlap(e.set, p.pageIds);
      if (score > 0) pairs.push({ pi, ei, score });
    });
  });
  pairs.sort(
    (x, y) =>
      y.score - x.score ||
      existingSets[x.ei].id.localeCompare(existingSets[y.ei].id) ||
      x.pi - y.pi,
  );

  const matches: (string | null)[] = proposed.map(() => null);
  const usedExisting = new Set<number>();
  const claimedProposed = new Set<number>();
  for (const { pi, ei } of pairs) {
    if (claimedProposed.has(pi) || usedExisting.has(ei)) continue;
    matches[pi] = existingSets[ei].id;
    claimedProposed.add(pi);
    usedExisting.add(ei);
  }

  const dissolved = existingSets
    .filter((_, ei) => !usedExisting.has(ei))
    .map((e) => e.id);

  return { matches, dissolved };
}
