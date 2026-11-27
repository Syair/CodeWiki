/**
 * GET /api/search-map — the command palette's second corpus: the Features
 * of the request's Feature map and every State chart of its wiki
 * (`map-search.ts`).
 *
 * Shipped whole once per palette open and matched in the browser, as the
 * Page metadata index is: a map's text and its charts' models are small.
 * Each chart is read out of its owner Page through the Page route's own
 * gate, so a result shows the model the owner Page renders. The index is
 * built once and kept until a Page or the Feature map changes
 * (`map-search-index.ts`).
 *
 * Read-only, and never an error for a wiki whose Feature map cannot be
 * read: that wiki has no Feature to find, and its charts and Page search go
 * on as before.
 */

import { etagJson, handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { readPageCharts } from "@/app/(app)/wiki/[slug]/page-charts";
import type { MapSearchIndex } from "@/lib/wiki/search/map-search";
import { loadMapSearchIndex } from "@/lib/wiki/search/map-search-index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const { wikiDir } = await requireProjectTarget(req);
    return etagJson(req, (await loadMapSearchIndex(wikiDir, readPageCharts)) satisfies MapSearchIndex);
  }, "api/search-map");
}
