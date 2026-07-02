/**
 * Reader-facing related-pages rail (ADR-0018, COD-18).
 *
 * Wires the pure `relatedPages` scorer (`relevance.ts`) to the pages on disk:
 * loads the routing map, derives the cross-link `linkedPairs` the same way the
 * graph does (`crossLinkEdges`), scores the page you're reading, and enriches
 * each result with the slug/title/type the rail needs to render a link. Unlike
 * the graph's shared-citation layer, this *keeps* already-linked pages — a
 * cross-linked neighbour that also shares code is the strongest kind of related
 * (it ranks top via the link bonus).
 *
 * Computed at view time, like the graph data layer — no schema change, no
 * generation (ADR-0018).
 */

import type { PageType } from "@/lib/wiki/schema";
import { ensureRoutingMap } from "@/lib/wiki/wiki-index";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";
import { crossLinkEdges } from "@/lib/wiki/page-graph";
import {
  relatedPages,
  linkedPairsFromEdges,
  type RelevanceOpts,
  type RelatedPage,
} from "@/lib/wiki/relevance";

/** A related page enriched with what the rail needs to render a link. */
export type RelatedPageView = RelatedPage & {
  slug: string;
  title: string;
  type: PageType;
};

/**
 * Top related pages for the page with id `pageId`, ready to render in the
 * reader rail. Returns `[]` for an unknown id, a missing map, or a page with no
 * scoring overlap. Results are already ranked by the blended score.
 */
export async function relatedPagesForReader(
  wikiDir: string,
  pageId: string,
  opts: RelevanceOpts = {},
  pages?: LoadedPage[],
): Promise<RelatedPageView[]> {
  const map = await ensureRoutingMap(wikiDir);

  const edges = await crossLinkEdges(wikiDir, map, pages);
  // Keep already-linked pairs — a cross-linked neighbour that also shares code
  // is the strongest kind of related (the link bonus ranks it top).
  const linkedPairs = linkedPairsFromEdges(edges);

  const related = relatedPages(map, pageId, { ...opts, linkedPairs });
  if (related.length === 0) return [];

  const byId = new Map(map.pages.map((p) => [p.id, p]));
  return related.flatMap((r) => {
    const page = byId.get(r.pageId);
    if (!page) return []; // scored id not in the map — skip rather than render a dead link
    return [{ ...r, slug: page.slug, title: page.title, type: page.type }];
  });
}
