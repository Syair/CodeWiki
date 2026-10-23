/**
 * Title-token matching — the shared primitive under the two *text*-based "find"
 * operations over the routing map: **coverage/dedup** (`findDuplicate`, expand.ts)
 * and **query retrieval** (`findRelated`, find-related.ts). Both tokenize titles
 * and score by token overlap; only their thresholds and shapes differ.
 *
 * This is deliberately *not* the citation-overlap **Page relatedness** notion
 * (`relevance.ts`, ADR-0018) — that scores page↔page over shared code, needs a
 * source page, and shares none of this. Two different questions ("does a title
 * match this text?" vs "do two pages cite the same code?"), two different homes.
 */

import type { RoutingMapEntry } from "@/lib/wiki/page/routing-map";

/** A routing-map page scored by title match, strongest first when ranked. */
export type TitleScore = { entry: RoutingMapEntry; score: number };

// Tokens too generic to carry meaning for a title match — dropping them stops
// "...flow" / "...module" suffixes from inflating the overlap score.
const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "and", "or", "for", "in", "on", "is", "how",
  "what", "with", "by", "page", "flow", "module", "overview", "via",
]);

/** Lowercase, split on non-alphanumerics, drop stopwords and 1–2 char noise. */
export function tokenize(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
  );
}

/** Overlap coefficient: |A ∩ B| / min(|A|, |B|). Favors "concept ⊆ title". */
export function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / Math.min(a.size, b.size);
}
