/**
 * Title-token matching — the shared primitive under the two *text*-based "find"
 * operations over the routing map: **coverage/dedup** (`findDuplicate`, expand.ts)
 * and **query retrieval** (`findRelated`, find-related.ts). Both tokenize titles
 * and score by token overlap; only their thresholds and shapes differ.
 *
 * This is deliberately *not* the citation-overlap **Page relatedness** notion
 * (`relevance.ts`) — that scores page↔page over shared code, needs a
 * source page, and shares none of this. Two different questions ("does a title
 * match this text?" vs "do two pages cite the same code?"), two different homes.
 */

import type { RoutingMapEntry } from "@/lib/wiki/store/routing-map";
import { normalizedText as normalizedTitle } from "@/lib/util/text-fold";
import { overlapCoefficient, TITLE_TERMS, textTerms } from "@/lib/util/text-match";

/** A routing-map page scored by title match, strongest first when ranked. */
export type TitleScore = { entry: RoutingMapEntry; score: number };

/** Fold case, split on non-alphanumerics, drop stopwords and 1–2 char noise. */
export function tokenize(s: string): Set<string> {
  return new Set(textTerms(s, TITLE_TERMS));
}

export { normalizedTitle };
export const SIMILAR_TITLE_SCORE = 0.6;

/** Exact titles need no tokens. A short name or a non-ASCII title can have none. */
export function titleMatcher(proposed: string) {
  const name = normalizedTitle(proposed);
  const tokens = tokenize(proposed);
  return (title: string) => {
    const exact = !!name && normalizedTitle(title) === name;
    const score = exact ? 1 : overlapCoefficient(tokens, tokenize(title));
    return { exact, score, near: !exact && score >= SIMILAR_TITLE_SCORE };
  };
}
