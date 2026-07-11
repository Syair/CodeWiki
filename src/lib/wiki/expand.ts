/**
 * Duplicate-page lookup for the expand endpoint (ADR-0014) — the **Dedup
 * check** (ADR-0029 renamed it from "coverage check"; Coverage now names the
 * file-tier accounting in `coverage.ts`).
 *
 * Expand is *retrieve-or-generate*: before generating a page for a concept,
 * we check whether a page for it already exists and, if so, return that page
 * instead of creating a near-duplicate. This dedup-at-source is the primary
 * guard against agent-driven sprawl.
 *
 * v1 matching is keyword/fuzzy over page titles in the routing map — no
 * embeddings (CodeWiki ships no LLM SDK). The title-token matcher itself lives
 * in `title-match.ts`, shared with query retrieval (`findRelated`); this module
 * is the *dedup* half — a single best match above a strict threshold. The
 * matcher is pure so it is unit-testable against a fixture map.
 */

import type { RoutingMap } from "@/lib/wiki/routing-map";
import {
  overlapCoefficient,
  tokenize,
  type TitleScore,
} from "@/lib/wiki/title-match";

/**
 * Best existing page duplicating `concept`, or null if nothing clears
 * `threshold`. Ties break toward the earlier page in the map's (slug-sorted)
 * order, so the result is deterministic.
 */
export function findDuplicate(
  map: RoutingMap,
  concept: string,
  threshold = 0.6,
): TitleScore | null {
  const conceptTokens = tokenize(concept);
  let best: TitleScore | null = null;
  for (const entry of map.pages) {
    const score = overlapCoefficient(conceptTokens, tokenize(entry.title));
    if (score > (best?.score ?? 0)) best = { entry, score };
  }
  return best && best.score >= threshold ? best : null;
}
