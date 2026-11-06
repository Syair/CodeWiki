/**
 * Query-based *find related* (ADR-0014, COD-44) — the "already covered, jump
 * there" retrieval behind a reader **Selection** and the Live endpoint's
 * `find_related`. Text match of a free-text query against page titles over the
 * routing map: no source page, no citation overlap.
 *
 * This is the *home* of query→page text relatedness — distinct from **Page
 * relatedness** (`relevance.ts`, ADR-0018), which scores page↔page over shared
 * code and needs an anchor page. The two share the word "related" and nothing
 * else; keeping them in separate, named modules is the point.
 *
 * The pure matcher (`findRelated`) is fixture-testable; `findRelatedHits` is the
 * thin I/O wrapper both callers (the `/api/find-related` route and the MCP
 * `findRelatedOp`) share, each passing its own resolved {@link WikiTarget}.
 */

import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import { overlapCoefficient } from "@/lib/util/text-match";
import { tokenize, type TitleScore } from "./title-match";
import { canonicalPageUrl } from "@/lib/wiki/page/page-url";

/**
 * Top-N existing pages related to `query` — read-only retrieval over the routing
 * map. Looser than `findDuplicate`'s dedup: a lower default threshold and a
 * ranked list rather than a single best match. Ties break by slug so results are
 * deterministic.
 */
export function findRelated(
  map: RoutingMap,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): TitleScore[] {
  const limit = opts.limit ?? 5;
  const minScore = opts.minScore ?? 0.2;
  const q = tokenize(query);
  return map.pages
    .map((entry) => ({ entry, score: overlapCoefficient(q, tokenize(entry.title)) }))
    .filter((c) => c.score >= minScore)
    .sort((a, b) => b.score - a.score || a.entry.slug.localeCompare(b.entry.slug))
    .slice(0, limit);
}

export type RelatedHit = {
  id: string;
  slug: string;
  title: string;
  url: string;
  score: number;
};

/** Top related pages for `query` over the wiki at `wikiDir` (builds the map if absent). */
export async function findRelatedHits(
  wikiDir: string,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): Promise<RelatedHit[]> {
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  return findRelated(map, query, {
    limit: opts.limit ?? 8,
    minScore: opts.minScore,
  }).map(({ entry, score }) => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: canonicalPageUrl(entry),
    score,
  }));
}
