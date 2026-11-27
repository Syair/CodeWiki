/**
 * What a Feature's links lead to in the wiki as it is on disk now.
 *
 * The Feature map names a Page by its id and a State chart by its owner Page
 * id and chart id, and holds nothing else about either. The title, the URL
 * and the chart's model are therefore read from the Pages on every ask: a
 * link whose target is gone is reported as such and is never shown as a link,
 * and nothing here is written back to the map.
 *
 * A link to a Page a structural change dissolved resolves to nothing, as any
 * gone Page does, and also names the successor the wiki recorded for it
 * (page-successors.ts) when that Page is on disk, so a reader can repair it.
 *
 * Reading a Page's State charts takes the Page compile, which lives with the
 * reader's components. It arrives as {@link ReadPageCharts}, so every caller
 * reads a chart through the one gate the Page itself is read through.
 *
 * What is read becomes {@link ResolvedLinks}; what a view shows is built from
 * those in feature-view-model.ts, which reads nothing and so also runs on the
 * client.
 */

import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import type { PageId } from "@/lib/wiki/page/id-format";
import { canonicalPageUrl, indexPagesById, pageById, pageIdKey } from "@/lib/wiki/page/page-url";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { liveSuccessor, NO_PAGE_SUCCESSORS, type PageSuccessors } from "@/lib/wiki/store/page-successors";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { chartLinksOf } from "@/lib/wiki/feature-map/outline";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import {
  buildFeatureView,
  chartLinkKey,
  namesOf,
  type FeatureView,
  type ResolvedLinks,
  type SharedThingNames,
  type StateChartResolution,
  type WikiPageRef,
} from "./feature-view-model";

export {
  buildFeatureView,
  namesOf,
  NO_NAMES,
  viewReason,
  type FeatureChartView,
  type FeaturePageView,
  type FeatureView,
  type RelatedFeatureView,
  type RelationReasonView,
  type ResolvedLinks,
  type SharedThingNames,
  type StateChartResolution,
  type WikiPageRef,
} from "./feature-view-model";

/** The State charts a Page source holds, or why the Page cannot be read. */
export type PageCharts =
  | { ok: true; charts: readonly StateChartModel[] }
  | { ok: false; errors: readonly string[] };

export type ReadPageCharts = (source: string) => Promise<PageCharts>;

/** The wiki's Pages by id, built once per request and shared by every lookup. */
export type WikiPageIndex = ReadonlyMap<string, LoadedPage>;

export function indexWikiPages(pages: readonly LoadedPage[]): WikiPageIndex {
  return indexPagesById(pages);
}

function pageRef(page: LoadedPage, id: PageId): WikiPageRef {
  // A Page whose frontmatter no longer parses still has a title line most of
  // the time, and a link that reads "auth-flow" is better than none.
  const title = page.frontmatter?.title ?? parseFrontmatterScalars(page.source).title ?? page.slug;
  return { id, title, url: canonicalPageUrl({ id, title }), slug: page.slug };
}

/** The Page a Page id names in this wiki, or null when no Page holds the id. */
export function findWikiPage(index: WikiPageIndex, pageId: PageId): WikiPageRef | null {
  const page = pageById(index, pageId);
  return page ? pageRef(page, pageId) : null;
}

/** The Page on disk the wiki recorded as the successor of a gone Page id, or null. */
export function findSuccessorPage(
  index: WikiPageIndex,
  successors: PageSuccessors,
  pageId: PageId,
): WikiPageRef | null {
  const successor = liveSuccessor(successors, pageId, (id) => pageById(index, id) !== null);
  return successor ? findWikiPage(index, successor) : null;
}

/** Read one State chart out of its owner Page. */
export async function resolveStateChart(
  index: WikiPageIndex,
  ownerPageId: PageId,
  chartId: string,
  readCharts: ReadPageCharts,
  successors: PageSuccessors = NO_PAGE_SUCCESSORS,
): Promise<StateChartResolution> {
  const page = pageById(index, ownerPageId);
  if (!page) {
    const owner = findSuccessorPage(index, successors, ownerPageId);
    if (!owner) return { status: "owner-missing" };
    const read = await readCharts(pageById(index, owner.id)!.source);
    return {
      status: "owner-missing",
      successor: { owner, holdsChart: read.ok && read.charts.some((chart) => chart.id === chartId) },
    };
  }
  const owner = pageRef(page, ownerPageId);
  const read = await readCharts(page.source);
  if (!read.ok) return { status: "owner-malformed", owner, errors: read.errors };
  const model = read.charts.find((chart) => chart.id === chartId);
  return model
    ? { status: "ok", owner, model }
    : { status: "chart-missing", owner, held: read.charts.map((chart) => chart.id) };
}

/**
 * Every Page and State chart `features` link, as the wiki holds them now.
 * Each chart is read through its owner Page once, however many Features link it.
 * `successors` names where dissolved Pages went; without it a gone Page is
 * only gone.
 */
export async function resolveLinks(
  features: readonly Feature[],
  index: WikiPageIndex,
  readCharts: ReadPageCharts,
  successors: PageSuccessors = NO_PAGE_SUCCESSORS,
): Promise<ResolvedLinks> {
  const pages: Record<string, WikiPageRef> = {};
  const successorPages: Record<string, WikiPageRef> = {};
  const addPage = (pageId: PageId) => {
    const key = pageIdKey(pageId);
    if (key in pages || key in successorPages) return;
    const page = findWikiPage(index, pageId);
    if (page) pages[key] = page;
    else {
      const successor = findSuccessorPage(index, successors, pageId);
      if (successor) successorPages[key] = successor;
    }
  };
  const charts = new Map<string, { ownerPageId: PageId; chartId: string }>();
  for (const feature of features) {
    for (const link of feature.pages) if (link.state === "linked") addPage(link.pageId);
    for (const chart of chartLinksOf(feature)) {
      addPage(chart.ownerPageId);
      charts.set(chartLinkKey(chart.ownerPageId, chart.chartId), chart);
    }
  }
  const resolved = await Promise.all(
    [...charts].map(
      async ([key, { ownerPageId, chartId }]) =>
        [key, await resolveStateChart(index, ownerPageId, chartId, readCharts, successors)] as const,
    ),
  );
  return { pages, charts: Object.fromEntries(resolved), successors: successorPages };
}

/** Resolve a Feature's Page links and State chart links against the wiki. */
export async function viewFeature(
  map: FeatureMap,
  feature: Feature,
  index: WikiPageIndex,
  readCharts: ReadPageCharts,
  successors: PageSuccessors = NO_PAGE_SUCCESSORS,
): Promise<FeatureView> {
  // What it shares with another Feature is one of its own links, so its own links name every reason.
  return buildFeatureView(map, feature, await resolveLinks([feature], index, readCharts, successors));
}

/**
 * The names of every Page and State chart the map links, for a view that
 * says what Features share. Each chart is read through its owner Page once,
 * however many Features link it.
 */
export async function nameSharedThings(
  map: FeatureMap,
  index: WikiPageIndex,
  readCharts: ReadPageCharts,
): Promise<SharedThingNames> {
  return namesOf(await resolveLinks(map.features, index, readCharts));
}
