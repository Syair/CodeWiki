/**
 * The Feature map as a planner or a writer needs it beside the Pages: which
 * Features exist, which Pages and State charts each already has, and what
 * each is still waiting for. It lets an Agent that proposes Pages name the
 * Feature a Page documents, and keeps it from proposing what exists.
 *
 * Pure and free of Node imports. It reads the map and writes nothing.
 */

import type { Feature, FeatureMap } from "./schema";

/** A State chart some Feature is waiting for: the id it will be written under, and its task. */
export type PendingChart = { chartId: string; task: string };

export type BriefFeature = {
  id: string;
  name: string;
  goal: string;
  /** Where the Feature stops, so a Page about it knows what to leave out. */
  boundary: string;
  /** Ids of the Pages that document it. */
  pages: string[];
  /** One sentence for each Page the map is still waiting for. */
  pagesToWrite: string[];
  stateChart: Feature["stateCharts"]["applicability"];
  /** The State charts it links, as `ownerPageId#chartId`. */
  charts: string[];
  /** The State charts the map is still waiting for. */
  chartsToWrite: PendingChart[];
};

export type FeatureBrief = {
  features: BriefFeature[];
  /** What the map knowingly leaves unanswered. */
  unknowns: string[];
  /** Features left out to stay inside the budget. */
  omitted: number;
};

const CHART_ID_MAX = 48;

/**
 * The chart id a pending State chart link is written under, derived from its
 * description. CodeWiki chooses the id, not the Agent that writes the chart:
 * the id is what a binding looks for on the published Page, so it has to be
 * known before the Page exists. The same description always gives the same
 * id, which is what makes a repeated binding find the chart it bound.
 */
export function pendingChartId(description: string): string {
  const words = description
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  let id = "";
  for (const word of words) {
    const next = id ? `${id}-${word}` : word;
    if (next.length > CHART_ID_MAX) break;
    id = next;
  }
  return id || "chart";
}

/** The State charts `feature` is waiting for, each under the id it will be written with. */
export function pendingChartsOf(feature: Feature): PendingChart[] {
  if (feature.stateCharts.applicability !== "applicable") return [];
  return feature.stateCharts.links.flatMap((link) =>
    link.state === "pending" ? [{ chartId: pendingChartId(link.description), task: link.description }] : [],
  );
}

function briefFeature(feature: Feature): BriefFeature {
  const charts =
    feature.stateCharts.applicability === "applicable"
      ? feature.stateCharts.links.flatMap((link) =>
          link.state === "linked" ? [`${link.ownerPageId}#${link.chartId}`] : [],
        )
      : [];
  return {
    id: feature.featureId,
    name: feature.name,
    goal: feature.userGoal,
    boundary: feature.boundary,
    pages: feature.pages.flatMap((link) => (link.state === "linked" ? [link.pageId] : [])),
    pagesToWrite: feature.pages.flatMap((link) => (link.state === "pending" ? [link.description] : [])),
    stateChart: feature.stateCharts.applicability,
    charts,
    chartsToWrite: pendingChartsOf(feature),
  };
}

/**
 * The brief of `map`, inside `charBudget` characters of JSON. Features that
 * are still waiting for a Page or a State chart come first, since those are
 * the ones a planner can act on; the rest follow in map order.
 */
export function buildFeatureBrief(map: FeatureMap, charBudget: number): FeatureBrief {
  const all = map.features.map(briefFeature);
  const waiting = all.filter((feature) => feature.pagesToWrite.length > 0 || feature.chartsToWrite.length > 0);
  const settled = all.filter((feature) => !waiting.includes(feature));
  const features: BriefFeature[] = [];
  for (const feature of [...waiting, ...settled]) {
    if (JSON.stringify([...features, feature]).length > charBudget) break;
    features.push(feature);
  }
  return { features, unknowns: [...map.unknowns], omitted: all.length - features.length };
}
