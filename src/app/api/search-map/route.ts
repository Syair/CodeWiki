/**
 * GET /api/search-map — the command palette's second corpus: the Features
 * of the request's Feature map and the State charts they link
 * (`map-search.ts`).
 *
 * Shipped whole once per palette open and matched in the browser, as the
 * Page metadata index is: a map's text and its charts' models are small.
 * Each chart is read out of its owner Page through the Page route's own
 * gate, so a result shows the model the owner Page renders.
 *
 * Read-only, and never an error for a wiki whose Feature map cannot be
 * read: that wiki has no Feature to find, which is an empty index, and Page
 * search goes on as before.
 */

import { etagJson, handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { readPageCharts } from "@/app/(app)/wiki/[slug]/page-charts";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { linkedCharts } from "@/lib/wiki/feature-map/outline";
import { indexWikiPages, resolveStateChart } from "@/lib/wiki/reader/feature-view";
import {
  buildMapSearchIndex,
  EMPTY_MAP_SEARCH_INDEX,
  type IndexedChart,
  type MapSearchIndex,
} from "@/lib/wiki/search/map-search";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const { wikiDir } = await requireProjectTarget(req);
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") return etagJson(req, EMPTY_MAP_SEARCH_INDEX satisfies MapSearchIndex);

    // `linkedCharts` names each chart once, however many Features link it.
    // A chart whose owner Page is gone or malformed has no model to search.
    const pages = indexWikiPages(await loadWikiPages(wikiDir));
    const charts = (
      await Promise.all(
        linkedCharts(load.map).map(async ({ ownerPageId, chartId }): Promise<IndexedChart[]> => {
          const chart = await resolveStateChart(pages, ownerPageId, chartId, readPageCharts);
          return chart.status === "ok" ? [{ owner: chart.owner, model: chart.model }] : [];
        }),
      )
    ).flat();

    return etagJson(req, buildMapSearchIndex(load.map, charts) satisfies MapSearchIndex);
  }, "api/search-map");
}
