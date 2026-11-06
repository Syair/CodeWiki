/**
 * Where a Page belongs in the navigation forest by its References alone: the
 * subset signal (ADR-0015) that ranks one Page as a parent for another. Both
 * the Consolidation re-parent scan and the auto-filing of a freshly generated
 * ad-hoc Page rank candidates here, so the two can never disagree about which
 * parent wins a tie.
 *
 * Pure over the Routing map, so it sits below every writer that files a Page.
 */

import type { RoutingMap, RoutingMapEntry } from "@/lib/wiki/routing-map";
import { roleOf } from "@/lib/wiki/schema";

function intersectionSize(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter;
}

/** Fraction of `child`'s refs contained in `parent` — "is child a subset?". */
export function subsetScore(child: Set<string>, parent: Set<string>): number {
  if (child.size === 0) return 0;
  return intersectionSize(child, parent) / child.size;
}

/**
 * A candidate parent, carrying everything the ranking needs. `score` is the
 * subset (recall) signal that has always driven the choice; `area` exists only
 * to break exact score ties (see {@link beats}).
 */
export type ParentCandidate = {
  id: string;
  score: number;
  /** The candidate is an Area overview — the hub Pages are meant to nest under. */
  area: boolean;
};

export function candidateFor(
  child: Set<string>,
  entry: RoutingMapEntry,
  refs: Set<string>,
): ParentCandidate {
  return {
    id: entry.id,
    score: subsetScore(child, refs),
    area: roleOf(entry) === "area",
  };
}

/**
 * Does candidate `a` outrank `b`? Subset score decides; on an exact tie the
 * Area hub beats a content page — an Area exists to parent the content in its
 * footprint, while a sibling that happens to share files does not — and the
 * smaller id keeps the choice deterministic across rebuilds. Small reference
 * sets make coarse fractions, so exact ties are common in practice; the hub
 * preference is what files a module page under its Area instead of an
 * unrelated same-score sibling with a luckier id. Same-role ties deliberately
 * stay on the id break: count-based signals point both ways in real wikis (a
 * tight candidate is sometimes the topical sibling, sometimes a mere leaf
 * peer), so the semantic call is left to the judge and the review gate.
 */
export function beats(a: ParentCandidate, b: ParentCandidate): boolean {
  if (a.score !== b.score) return a.score > b.score;
  if (a.area !== b.area) return a.area;
  return a.id < b.id;
}

type ParentSuggestion = { parent: string; score: number };

/**
 * Pick the best forest parent for a page whose cited code files are `refs`,
 * using the same subset signal the consolidation re-parent uses (ADR-0015):
 * the existing page whose references most contain this page's. Used to auto-
 * file a freshly generated ad-hoc page instead of dropping it at the root.
 *
 * Returns null when nothing clears `threshold` (the page stays a root) or when
 * the page cites no code. `excludeId` keeps a page off its own candidate list
 * on regen.
 */
export function pickParentByReferences(
  map: RoutingMap,
  refs: string[],
  opts: { threshold?: number; excludeId?: string } = {},
): ParentSuggestion | null {
  const threshold = opts.threshold ?? 0.6;
  const child = new Set(refs);
  if (child.size === 0) return null;
  let best: ParentCandidate | null = null;
  for (const p of map.pages) {
    if (p.id === opts.excludeId || p.references.length === 0) continue;
    const candidate = candidateFor(child, p, new Set(p.references));
    if (best === null || beats(candidate, best)) best = candidate;
  }
  return best && best.score >= threshold ? { parent: best.id, score: best.score } : null;
}
