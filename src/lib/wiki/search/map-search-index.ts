/**
 * The map search index as the server serves it: every Feature of the Feature
 * map and every State chart of the wiki, built once and kept per wiki dir
 * until something it was built from changes.
 *
 * A State chart is indexed whether or not a Feature links it: a chart lives
 * in its owner Page, and a reader looking for a task should find it there
 * before any Feature names it. Each chart is read through the caller's
 * `readCharts`, the Page route's own gate, so a result shows the model the
 * owner Page renders.
 *
 * The cache key is the Page corpus fingerprint joined with the Feature map
 * file's metadata. A Publication, a Page delete or move, and a Map integrator
 * write each move one of them, so the next read rebuilds; nothing has to
 * remember to invalidate it. No query reaches an Agent.
 */

import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { featureMapPath } from "@/lib/wiki/store/layout";
import {
  createCorpusCache,
  loadWikiPages,
  pageCorpusFingerprint,
  type LoadedPage,
} from "@/lib/wiki/store/wiki-pages";
import { buildMapSearchIndex, type IndexedChart, type MapSearchIndex } from "./map-search";

/** Bump when the fields or ordering of the index change. */
const MAP_SEARCH_INDEX_VERSION = 3;

/** A long-lived server may serve several projects; retain only a small LRU. */
const MAP_SEARCH_CACHE_MAX_TARGETS = 32;

/** How a Page's State charts are read: the Page route's format check and compile. */
export type ReadCharts = (
  source: string,
) => Promise<{ ok: true; charts: readonly StateChartModel[] } | { ok: false; errors: readonly string[] }>;

const cache = createCorpusCache<MapSearchIndex>(MAP_SEARCH_CACHE_MAX_TARGETS);

/** Test/diagnostic hook. */
export function _clearMapSearchIndexCache(): void {
  cache.clear();
}

/** The Feature map file's identity from its metadata, as the corpus fingerprint takes a Page's. */
async function mapStamp(wikiDir: string): Promise<string> {
  try {
    const info = await stat(featureMapPath(wikiDir), { bigint: true });
    return `${info.size}\0${info.mtimeNs}\0${info.ctimeNs}`;
  } catch {
    return "absent";
  }
}

async function indexVersion(wikiDir: string): Promise<string> {
  const [pages, map] = await Promise.all([pageCorpusFingerprint(wikiDir), mapStamp(wikiDir)]);
  return createHash("sha1")
    .update(String(MAP_SEARCH_INDEX_VERSION))
    .update("\0")
    .update(pages)
    .update("\0")
    .update(map)
    .digest("hex");
}

/**
 * Every State chart a Page of the wiki holds, in the Pages' order. A Page
 * with no id has no chart identity; one that does not render has no chart.
 */
async function chartsOf(pages: readonly LoadedPage[], readCharts: ReadCharts) {
  let skipped = 0;
  const read = await Promise.all(
    pages.map(async (page): Promise<IndexedChart[]> => {
      // A cheap test first: compiling every Page to find the few with a chart would cost the whole wiki.
      if (!page.source.includes("<StateChart")) return [];
      if (!page.id || !page.frontmatter) {
        skipped++;
        return [];
      }
      const owner = { id: page.id as PageId, title: page.frontmatter.title };
      const held = await readCharts(page.source);
      if (!held.ok) skipped++;
      return held.ok ? held.charts.map((model) => ({ owner, model })) : [];
    }),
  );
  return { charts: read.flat(), skipped };
}

export async function loadMapSearchIndex(
  wikiDir: string,
  readCharts: ReadCharts,
  options?: { loadPages?: typeof loadWikiPages },
): Promise<MapSearchIndex> {
  const loadPages = options?.loadPages ?? loadWikiPages;
  return cache.load(
    wikiDir,
    async (target) => {
      const [load, pages] = await Promise.all([loadFeatureMap(target), loadPages(target)]);
      // A map that cannot be read has no Feature to find; its charts are still the wiki's.
      const { charts, skipped } = await chartsOf(pages, readCharts);
      return {
        ...buildMapSearchIndex(load.status === "ok" ? load.map : null, charts),
        ...(load.status !== "ok" && load.status !== "missing" ? { unreadableMap: true } : {}),
        ...(skipped ? { skippedChartPages: skipped } : {}),
      };
    },
    { version: await indexVersion(wikiDir) },
  );
}
