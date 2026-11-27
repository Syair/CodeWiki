/**
 * What a Feature's level of the map shows, built from {@link ResolvedLinks}:
 * the Pages and State charts the map links, as the wiki held them when the
 * request was served.
 *
 * Nothing here reads the wiki, so the Feature map's client view builds a
 * Feature's view the moment a reader opens it, from the links the server
 * resolved once for the whole map (feature-view.ts). What the wiki holds is
 * still read on every request: a later request resolves the links again.
 */

import type { PageId } from "@/lib/wiki/page/id-format";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { LinkStates } from "@/lib/wiki/feature-map/link-states";
import { domainPath } from "@/lib/wiki/feature-map/outline";
import { relatedFeatures, relateFeatures, type FeatureRelationReason } from "@/lib/wiki/feature-map/relations";
import type { Feature, FeatureDomain, FeatureMap } from "@/lib/wiki/feature-map/schema";

/**
 * A Page of the wiki as a link needs it. `url` is project-relative. `slug`
 * names its file, which is what the wiki's freshness rollup is keyed by.
 */
export type WikiPageRef = { id: PageId; title: string; url: string; slug?: string };

/**
 * - `ok`: the chart, as its owner Page holds it now;
 * - `owner-missing`: no Page of this wiki has the owner Page id. `successor`
 *   is the Page a structural change folded the owner into, when the wiki
 *   recorded one that is on disk, and whether it holds a chart of this id:
 *   only then is the link offered to be bound to it;
 * - `owner-malformed`: the owner Page cannot be read, with what is wrong;
 * - `chart-missing`: the owner Page reads, and holds no chart of that id.
 *   `held` lists the chart ids it does hold.
 */
export type StateChartResolution =
  | { status: "ok"; owner: WikiPageRef; model: StateChartModel }
  | { status: "owner-missing"; successor?: { owner: WikiPageRef; holdsChart: boolean } }
  | { status: "owner-malformed"; owner: WikiPageRef; errors: readonly string[] }
  | { status: "chart-missing"; owner: WikiPageRef; held: string[] };

export type FeaturePageView =
  | { state: "linked"; page: WikiPageRef }
  /**
   * The map links a Page id that no Page of the wiki holds any more.
   * `successor` is the Page a structural change folded it into, when the wiki
   * recorded one that is on disk: the link needs repair, and can be bound to
   * it. Without one the Page is simply gone.
   */
  | { state: "missing"; pageId: PageId; successor?: WikiPageRef }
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
 * A shared Page or State chart is a reason only while the link leads
 * somewhere ({@link linkStatesOf}). `page` and `owner` are null, and `task`
 * is null, only for a reason named without the wiki ({@link NO_NAMES}).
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
 * The Pages and State charts some Features link, as the wiki held them: a
 * Page id with no entry is one no Page holds, and every chart a Feature links
 * has its resolution. Plain data, so it crosses from the server to the client
 * as it is.
 */
export type ResolvedLinks = {
  /** By {@link pageIdKey}. */
  pages: Readonly<Record<string, WikiPageRef>>;
  /** By {@link chartLinkKey}. */
  charts: Readonly<Record<string, StateChartResolution>>;
  /**
   * By {@link pageIdKey} of a linked id no Page holds: the Page the wiki
   * recorded as its successor, when that Page is on disk.
   */
  successors?: Readonly<Record<string, WikiPageRef>>;
};

/** One State chart's key: its identity is the owner Page id and the chart id. */
export function chartLinkKey(ownerPageId: PageId, chartId: string): string {
  return `${pageIdKey(ownerPageId)} ${chartId}`;
}

/** The names `links` holds. */
export function namesOf(links: ResolvedLinks): SharedThingNames {
  return {
    page: (pageId) => links.pages[pageIdKey(pageId)] ?? null,
    chartTask: (ownerPageId, chartId) => {
      const resolution = links.charts[chartLinkKey(ownerPageId, chartId)];
      return resolution?.status === "ok" ? resolution.model.task : null;
    },
  };
}

/**
 * Where each link leads now, as the map's summary levels and its relations
 * read it: the words the Feature's own level uses for the same link. A Page
 * link leads to its Page, or needs repair when the wiki recorded a successor
 * on disk; a chart link leads to its chart, or needs repair when its owner's
 * successor holds a chart of that id. Anything else is missing.
 */
export function linkStatesOf(links: ResolvedLinks): LinkStates {
  return {
    page: (pageId) => {
      const key = pageIdKey(pageId);
      if (links.pages[key]) return "live";
      return links.successors?.[key] ? "needs-repair" : "missing";
    },
    chart: (ownerPageId, chartId) => {
      const resolution = links.charts[chartLinkKey(ownerPageId, chartId)];
      if (resolution?.status === "ok") return "live";
      return resolution?.status === "owner-missing" && resolution.successor?.holdsChart ? "needs-repair" : "missing";
    },
  };
}

/** A Feature's view, from links resolved for at least that Feature. */
export function buildFeatureView(map: FeatureMap, feature: Feature, links: ResolvedLinks): FeatureView {
  const names = namesOf(links);
  const pages = feature.pages.map((link): FeaturePageView => {
    if (link.state === "pending") return link;
    const page = names.page(link.pageId);
    if (page) return { state: "linked", page };
    const successor = links.successors?.[pageIdKey(link.pageId)];
    return successor ? { state: "missing", pageId: link.pageId, successor } : { state: "missing", pageId: link.pageId };
  });

  const chartLinks = feature.stateCharts.applicability === "applicable" ? feature.stateCharts.links : [];
  const charts = chartLinks.map((link): FeatureChartView => {
    if (link.state === "pending") return link;
    const { ownerPageId, chartId } = link;
    const resolution: StateChartResolution = links.charts[chartLinkKey(ownerPageId, chartId)] ?? {
      status: "owner-missing",
    };
    return resolution.status === "ok"
      ? { state: "linked", owner: resolution.owner, model: resolution.model }
      : { state: "unavailable", ownerPageId, chartId, resolution };
  });

  // Resolved for at least this Feature, so every thing it shares is among them.
  const related = relatedFeatures(relateFeatures(map, linkStatesOf(links)), feature).map(
    (other): RelatedFeatureView => ({
      feature: other.feature,
      domains: domainPath(map, other.feature),
      reasons: other.reasons.map((reason) => viewReason(reason, names)),
    }),
  );

  return { feature, domains: domainPath(map, feature), pages, charts, related };
}
