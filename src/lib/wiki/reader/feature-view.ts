/**
 * What a Feature's links lead to in the wiki as it is on disk now.
 *
 * The Feature map names a Page by its id and a State chart by its owner Page
 * id and chart id, and holds nothing else about either. The title, the URL
 * and the chart's model are therefore read from the Pages on every ask: a
 * link whose target is gone is reported as such and is never shown as a link,
 * and nothing here is written back to the map.
 *
 * Reading a Page's State charts takes the Page compile, which lives with the
 * reader's components. It arrives as {@link ReadPageCharts}, so every caller
 * reads a chart through the one gate the Page itself is read through.
 */

import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import type { PageId } from "@/lib/wiki/page/id-format";
import { canonicalPageUrl, indexPagesById, pageById, pageIdKey } from "@/lib/wiki/page/page-url";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { domainPath, linkedCharts } from "@/lib/wiki/feature-map/outline";
import { relatedFeatures, relateFeatures, type FeatureRelationReason } from "@/lib/wiki/feature-map/relations";
import type { Feature, FeatureDomain, FeatureMap } from "@/lib/wiki/feature-map/schema";

/** The State charts a Page source holds, or why the Page cannot be read. */
export type PageCharts =
  | { ok: true; charts: readonly StateChartModel[] }
  | { ok: false; errors: readonly string[] };

export type ReadPageCharts = (source: string) => Promise<PageCharts>;

/** A Page of the wiki as a link needs it. `url` is project-relative. */
export type WikiPageRef = { id: PageId; title: string; url: string };

/** The wiki's Pages by id, built once per request and shared by every lookup. */
export type WikiPageIndex = ReadonlyMap<string, LoadedPage>;

export function indexWikiPages(pages: readonly LoadedPage[]): WikiPageIndex {
  return indexPagesById(pages);
}

function pageRef(page: LoadedPage, id: PageId): WikiPageRef {
  // A Page whose frontmatter no longer parses still has a title line most of
  // the time, and a link that reads "auth-flow" is better than none.
  const title = page.frontmatter?.title ?? parseFrontmatterScalars(page.source).title ?? page.slug;
  return { id, title, url: canonicalPageUrl({ id, title }) };
}

/** The Page a Page id names in this wiki, or null when no Page holds the id. */
export function findWikiPage(index: WikiPageIndex, pageId: PageId): WikiPageRef | null {
  const page = pageById(index, pageId);
  return page ? pageRef(page, pageId) : null;
}

/**
 * - `ok`: the chart, as its owner Page holds it now;
 * - `owner-missing`: no Page of this wiki has the owner Page id;
 * - `owner-malformed`: the owner Page cannot be read, with what is wrong;
 * - `chart-missing`: the owner Page reads, and holds no chart of that id.
 *   `held` lists the chart ids it does hold.
 */
export type StateChartResolution =
  | { status: "ok"; owner: WikiPageRef; model: StateChartModel }
  | { status: "owner-missing" }
  | { status: "owner-malformed"; owner: WikiPageRef; errors: readonly string[] }
  | { status: "chart-missing"; owner: WikiPageRef; held: string[] };

/** Read one State chart out of its owner Page. */
export async function resolveStateChart(
  index: WikiPageIndex,
  ownerPageId: PageId,
  chartId: string,
  readCharts: ReadPageCharts,
): Promise<StateChartResolution> {
  const page = pageById(index, ownerPageId);
  if (!page) return { status: "owner-missing" };
  const owner = pageRef(page, ownerPageId);
  const read = await readCharts(page.source);
  if (!read.ok) return { status: "owner-malformed", owner, errors: read.errors };
  const model = read.charts.find((chart) => chart.id === chartId);
  return model
    ? { status: "ok", owner, model }
    : { status: "chart-missing", owner, held: read.charts.map((chart) => chart.id) };
}

export type FeaturePageView =
  | { state: "linked"; page: WikiPageRef }
  /** The map links a Page id that no Page of the wiki holds any more. */
  | { state: "missing"; pageId: PageId }
  | { state: "pending"; description: string };

export type FeatureChartView =
  | { state: "linked"; owner: WikiPageRef; model: StateChartModel }
  | {
      state: "unavailable";
      ownerPageId: PageId;
      chartId: string;
      resolution: Exclude<StateChartResolution, { status: "ok" }>;
    }
  | { state: "pending"; description: string };

/**
 * Why two Features relate, with the shared thing as the wiki holds it now.
 * `page` and `owner` are null for an id no Page of the wiki holds any more,
 * and `task` is null for a chart that cannot be read: the reason still
 * stands, since the map names the same id on both Features.
 */
export type RelationReasonView =
  | { kind: "state-chart"; chartId: string; owner: WikiPageRef | null; task: string | null }
  | { kind: "page"; pageId: PageId; page: WikiPageRef | null }
  | { kind: "source-file"; path: string };

/** A Feature that relates to the one being read, and why. */
export type RelatedFeatureView = {
  feature: Feature;
  /** The Feature domains it sits inside, outermost first. */
  domains: FeatureDomain[];
  /** Strongest kind first; never empty. */
  reasons: RelationReasonView[];
};

/** One Feature with everything its level of the map shows, in the map's order. */
export type FeatureView = {
  feature: Feature;
  /** The Feature domains it sits inside, outermost first. */
  domains: FeatureDomain[];
  pages: FeaturePageView[];
  /** Empty unless a State chart is applicable to the Feature. */
  charts: FeatureChartView[];
  /** The Features that share a State chart, a Page or a source file with it. */
  related: RelatedFeatureView[];
};

/** Resolve a Feature's Page links and State chart links against the wiki. */
export async function viewFeature(
  map: FeatureMap,
  feature: Feature,
  index: WikiPageIndex,
  readCharts: ReadPageCharts,
): Promise<FeatureView> {
  const pages = feature.pages.map((link): FeaturePageView => {
    if (link.state === "pending") return link;
    const page = findWikiPage(index, link.pageId);
    return page ? { state: "linked", page } : { state: "missing", pageId: link.pageId };
  });

  const links = feature.stateCharts.applicability === "applicable" ? feature.stateCharts.links : [];
  const charts = await Promise.all(
    links.map(async (link): Promise<FeatureChartView> => {
      if (link.state === "pending") return link;
      const { ownerPageId, chartId } = link;
      const resolution = await resolveStateChart(index, ownerPageId, chartId, readCharts);
      return resolution.status === "ok"
        ? { state: "linked", owner: resolution.owner, model: resolution.model }
        : { state: "unavailable", ownerPageId, chartId, resolution };
    }),
  );

  const names: SharedThingNames = {
    page: (pageId) => findWikiPage(index, pageId),
    // A shared chart is one this Feature links, so its model is already read.
    chartTask: (ownerPageId, chartId) =>
      charts.flatMap((chart) =>
        chart.state === "linked" && chart.model.id === chartId && chart.owner.id === ownerPageId
          ? [chart.model.task]
          : [],
      )[0] ?? null,
  };
  const related = relatedFeatures(relateFeatures(map), feature).map(
    (other): RelatedFeatureView => ({
      feature: other.feature,
      domains: domainPath(map, other.feature),
      reasons: other.reasons.map((reason) => viewReason(reason, names)),
    }),
  );

  return { feature, domains: domainPath(map, feature), pages, charts, related };
}

/**
 * What the wiki calls a Page or a State chart the map names, now: a Page's
 * title and URL, a chart's task. Null for a Page no Page holds any more, and
 * for a chart that cannot be read.
 */
export type SharedThingNames = {
  page: (pageId: PageId) => WikiPageRef | null;
  chartTask: (ownerPageId: PageId, chartId: string) => string | null;
};

/** Names that know no Page and no chart: a view given none says each is gone. */
export const NO_NAMES: SharedThingNames = { page: () => null, chartTask: () => null };

/** A reason two Features relate, with the shared thing as the wiki holds it now. */
export function viewReason(reason: FeatureRelationReason, names: SharedThingNames): RelationReasonView {
  switch (reason.kind) {
    case "state-chart":
      return {
        kind: "state-chart",
        chartId: reason.chartId,
        owner: names.page(reason.ownerPageId),
        task: names.chartTask(reason.ownerPageId, reason.chartId),
      };
    case "page":
      return { kind: "page", pageId: reason.pageId, page: names.page(reason.pageId) };
    case "source-file":
      return reason;
  }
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
  const tasks = new Map<string, string>();
  const keyOf = (ownerPageId: PageId, chartId: string) => `${pageIdKey(ownerPageId)} ${chartId}`;
  await Promise.all(
    linkedCharts(map).map(async ({ ownerPageId, chartId }) => {
      const resolution = await resolveStateChart(index, ownerPageId, chartId, readCharts);
      if (resolution.status === "ok") tasks.set(keyOf(ownerPageId, chartId), resolution.model.task);
    }),
  );
  return {
    page: (pageId) => findWikiPage(index, pageId),
    chartTask: (ownerPageId, chartId) => tasks.get(keyOf(ownerPageId, chartId)) ?? null,
  };
}
