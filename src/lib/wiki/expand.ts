/**
 * Coverage lookup for the expand endpoint (ADR-0014).
 *
 * Expand is *retrieve-or-generate*: before generating a page for a concept,
 * we check whether the wiki already covers it and, if so, return the existing
 * page instead of creating a near-duplicate. This dedup-at-source is the
 * primary guard against agent-driven sprawl.
 *
 * v1 matching is keyword/fuzzy over page titles in the routing map — no
 * embeddings (CodeWiki ships no LLM SDK). Semantic ranking is a noted later
 * refinement. The matcher is pure so it is unit-testable against a fixture map.
 */

import type { RoutingMap, RoutingMapEntry } from "@/lib/wiki/routing-map";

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
function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / Math.min(a.size, b.size);
}

export type Coverage = { entry: RoutingMapEntry; score: number };

/**
 * Best existing page covering `concept`, or null if nothing clears `threshold`.
 * Ties break toward the earlier page in the map's (slug-sorted) order, so the
 * result is deterministic.
 */
export function findCoverage(
  map: RoutingMap,
  concept: string,
  threshold = 0.6,
): Coverage | null {
  const conceptTokens = tokenize(concept);
  let best: Coverage | null = null;
  for (const entry of map.pages) {
    const score = overlapCoefficient(conceptTokens, tokenize(entry.title));
    if (score > (best?.score ?? 0)) best = { entry, score };
  }
  return best && best.score >= threshold ? best : null;
}

/**
 * Top-N existing pages related to `query`, for Button A "find related"
 * (ADR-0014) — read-only retrieval over the routing map. Looser than
 * `findCoverage`'s dedup: a lower default threshold and a ranked list rather
 * than a single best match. Ties break by slug so results are deterministic.
 */
export function findRelated(
  map: RoutingMap,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): Coverage[] {
  const limit = opts.limit ?? 5;
  const minScore = opts.minScore ?? 0.2;
  const q = tokenize(query);
  return map.pages
    .map((entry) => ({ entry, score: overlapCoefficient(q, tokenize(entry.title)) }))
    .filter((c) => c.score >= minScore)
    .sort((a, b) => b.score - a.score || a.entry.slug.localeCompare(b.entry.slug))
    .slice(0, limit);
}
