/**
 * Where a Feature's Page and State chart links lead in the wiki now, as the
 * map's summary levels read it: the card, the list row and the relations.
 *
 * The map names a Page by its id and a chart by its owner Page id and chart
 * id, and holds nothing else about either, so whether a link still leads
 * somewhere is read from the wiki by the reader (feature-view-model.ts) and
 * handed in here. A level given none reads every link as live, which is what
 * the map alone can say.
 *
 * Free of Node imports, so a client component can import it.
 */

import type { PageId } from "@/lib/wiki/page/id-format";
import { chartLinksOf } from "./outline";
import type { Feature } from "./schema";

/**
 * - `live`: the link leads to a Page, or to a chart its owner Page holds;
 * - `needs-repair`: its Page was folded into a successor that can take the
 *   link (for a chart, one that holds a chart of that id), so a person can
 *   bind it there;
 * - `missing`: it leads nowhere, and nothing is offered to bind it to.
 */
export type LinkState = "live" | "needs-repair" | "missing";

export type LinkStates = {
  page: (pageId: PageId) => LinkState;
  chart: (ownerPageId: PageId, chartId: string) => LinkState;
};

/** Every link read as live: the map alone, read without the wiki. */
export const ALL_LINKS_LIVE: LinkStates = { page: () => "live", chart: () => "live" };

/** A Feature's links that do not lead anywhere now, by what can be done about them. */
export type LinkRepair = { needsRepair: number; missing: number };

/** Every Page and State chart link of `feature` that is not live, counted. */
export function linkRepairOf(feature: Feature, states: LinkStates): LinkRepair {
  const each = [
    ...feature.pages.flatMap((link) => (link.state === "linked" ? [states.page(link.pageId)] : [])),
    ...chartLinksOf(feature).map(({ ownerPageId, chartId }) => states.chart(ownerPageId, chartId)),
  ];
  return {
    needsRepair: each.filter((state) => state === "needs-repair").length,
    missing: each.filter((state) => state === "missing").length,
  };
}

/** The Pages `feature` links that lead to a Page now. */
export function livePages(feature: Feature, states: LinkStates): number {
  return feature.pages.filter((link) => link.state === "linked" && states.page(link.pageId) === "live").length;
}

/** Whether `feature` links a State chart its owner Page holds now. */
export function linksLiveChart(feature: Feature, states: LinkStates): boolean {
  return chartLinksOf(feature).some(({ ownerPageId, chartId }) => states.chart(ownerPageId, chartId) === "live");
}
