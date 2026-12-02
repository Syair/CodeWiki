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
import {
  relatedFeatures,
  relateFeatures,
  type FeatureRelationReason,
  type HandOverEnd,
} from "@/lib/wiki/feature-map/relations";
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
  | { kind: "hand-over"; from: HandOverEnd; to: HandOverEnd }
  | { kind: "page"; pageId: PageId; page: WikiPageRef | null }
  | { kind: "source-file"; path: string };

/**
 * Another project's Feature, as this machine finds it now:
 * - `live`: its project is registered here and its map holds the Feature;
 * - `retired`: that map retired it, with what took its place;
 * - `missing`: that map holds no Feature of that id, live or retired;
 * - `unreadable`: the project is registered and its map cannot be read;
 * - `unregistered`: no checkout on this machine holds the Project id;
 * - `ambiguous`: several do, and the user has bound none of them.
 *
 * `url` and `successors[].url` are canonical reader URLs (`/p/<id>/wiki/...`).
 */
export type ForeignFeatureView =
  | { state: "live"; projectName: string; name: string; url: string }
  | { state: "retired"; projectName: string; name: string; successors: { name: string; url: string }[] }
  | { state: "missing"; projectName: string }
  | { state: "unreadable"; projectName: string }
  | { state: "unregistered" }
  | { state: "ambiguous" };

/** A Feature of another project that hands over to one of this map's. */
export type ForeignSourceView = { projectName: string; name: string; url: string };

/**
 * The other end of each hand-over that crosses projects, read by the app
 * from the other projects' maps when the request was served, and stored
 * nowhere. Plain data, like {@link ResolvedLinks}.
 */
export type CrossProjectLinks = {
  /** By {@link foreignKey} of each hand-over to another project this map holds. */
  targets: Readonly<Record<string, ForeignFeatureView>>;
  /** By Feature id of this map: the Features of other Workspace members that hand over to it. */
  reachedFrom: Readonly<Record<string, readonly ForeignSourceView[]>>;
  /** The Workspaces this project is a member of, each with a Feature map of all its members. */
  workspaces?: readonly WorkspaceRef[];
};

/** A **Workspace**, as a link to its Feature map names it. */
export type WorkspaceRef = { id: string; name: string };

/** One hand-over to another project's Feature: its Project id and Feature id. */
export function foreignKey(projectId: string, featureId: string): string {
  return `${projectId} ${featureId}`;
}

/**
 * Where the selected Feature hands over to: a Feature of this map, or one of
 * another project, `unverified` when it was written without that project's
 * map in view and `target` null when the app did not look.
 */
export type HandOverView =
  | { kind: "local"; feature: Feature }
  | {
      kind: "foreign";
      projectId: string;
      featureId: string;
      unverified: boolean;
      target: ForeignFeatureView | null;
    };

/** A Feature that hands over to the selected one, in this map or another member's. */
export type ReachedFromView = { kind: "local"; feature: Feature } | ({ kind: "foreign" } & ForeignSourceView);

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
  /** The Features that share a State chart, a Page or a source file with it, or a hand-over. */
  related: RelatedFeatureView[];
  /** Where it hands over to, in the map's order of its hand-overs. */
  handsOverTo: HandOverView[];
  /** What hands over to it: this map's Features in the map's order, then other projects'. Derived, stored nowhere. */
  reachedFrom: ReachedFromView[];
  /** The Workspaces whose Feature map shows it; absent where the reader did not look. */
  workspaces?: readonly WorkspaceRef[];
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
    case "hand-over":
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
  /** The other end of each hand-over that crosses projects; absent where the reader did not look. */
  crossProject?: CrossProjectLinks;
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

  const byId = new Map(map.features.map((entry) => [entry.featureId as string, entry]));
  const handsOverTo = feature.handsOverTo.flatMap((entry): HandOverView[] => {
    if (!("projectId" in entry)) {
      const target = byId.get(entry.featureId);
      return target ? [{ kind: "local", feature: target }] : [];
    }
    return [
      {
        kind: "foreign",
        projectId: entry.projectId,
        featureId: entry.featureId,
        unverified: entry.unverified === true,
        target: links.crossProject?.targets[foreignKey(entry.projectId, entry.featureId)] ?? null,
      },
    ];
  });
  const reachedFrom: ReachedFromView[] = [
    ...map.features
      .filter((other) =>
        other.handsOverTo.some((entry) => !("projectId" in entry) && entry.featureId === feature.featureId),
      )
      .map((other) => ({ kind: "local" as const, feature: other })),
    ...(links.crossProject?.reachedFrom[feature.featureId] ?? []).map((source) => ({
      kind: "foreign" as const,
      ...source,
    })),
  ];

  return {
    feature,
    domains: domainPath(map, feature),
    pages,
    charts,
    related,
    handsOverTo,
    reachedFrom,
    ...(links.crossProject?.workspaces ? { workspaces: links.crossProject.workspaces } : {}),
  };
}
