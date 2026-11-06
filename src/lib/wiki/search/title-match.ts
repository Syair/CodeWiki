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

import type { RoutingMapEntry } from "@/lib/wiki/store/routing-map";
import { TITLE_TERMS, textTerms } from "@/lib/util/text-match";

/** A routing-map page scored by title match, strongest first when ranked. */
export type TitleScore = { entry: RoutingMapEntry; score: number };

/** Fold case, split on non-alphanumerics, drop stopwords and 1–2 char noise. */
export function tokenize(s: string): Set<string> {
  return new Set(textTerms(s, TITLE_TERMS));
}
