/**
 * Shared "find related pages" read op (ADR-0014, COD-44).
 *
 * The Button-A retrieval — query → top related page refs from the routing map —
 * is needed by two callers: the GUI HTTP route (`/api/find-related`) and the
 * live MCP `find_related` tool (`findRelatedOp`). Both previously inlined the
 * same `loadRoutingMap → findRelated → .map(...)` block; this module is the one
 * copy. Each caller resolves its own {@link WikiTarget} (app vs agent adapter)
 * and passes the resolved `wikiDir` in.
 *
 * Pure title matching lives in `expand.ts` (`findRelated`, fixture-testable);
 * this is the thin I/O wrapper that loads the map first.
 */

import { loadRoutingMap, writeRoutingMap } from "@/lib/wiki/routing-map";
import { findRelated } from "@/lib/wiki/expand";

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
): Promise<RelatedHit[]> {
  const map = (await loadRoutingMap(wikiDir)) ?? (await writeRoutingMap(wikiDir));
  return findRelated(map, query, { limit: 8 }).map(({ entry, score }) => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: `/wiki/${entry.slug}`,
    score,
  }));
}
