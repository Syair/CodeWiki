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
import { overlapCoefficient } from "@/lib/wiki/text-match";
import { tokenize, type TitleScore } from "@/lib/wiki/title-match";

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
  return findDuplicates(map, concept, { threshold, limit: 1 })[0] ?? null;
}

/**
 * Return the strongest duplicate candidates after ranking the whole corpus.
 * The limit is applied to the ranked result, never to the input page order;
 * this keeps a high-scoring page discoverable even when its slug sorts late.
 */
export function findDuplicates(
  map: RoutingMap,
  concept: string,
  opts: { threshold?: number; limit?: number } = {},
): TitleScore[] {
  const threshold = opts.threshold ?? 0.6;
  const limit = Math.max(1, opts.limit ?? map.pages.length);
  const conceptTokens = tokenize(concept);
  const ranked: TitleScore[] = [];
  for (const entry of map.pages) {
    const score = overlapCoefficient(conceptTokens, tokenize(entry.title));
    if (score >= threshold) ranked.push({ entry, score });
  }
  ranked.sort(
    (a, b) => b.score - a.score || a.entry.slug.localeCompare(b.entry.slug),
  );
  return ranked.slice(0, limit);
}
