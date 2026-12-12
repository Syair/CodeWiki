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
  omittedPending: number;
  omittedUnknowns: number;
  targetOmitted?: "missing" | "budget";
  /** Last pending Feature included, for the next run in the same checkout. */
  nextAfter?: string;
};

export type FeatureFocus = {
  featureId?: string;
  focusFiles?: readonly string[];
  focusAreaIds?: readonly string[];
  rotateAfter?: string;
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

function rankedFeatures(map: FeatureMap, focus: FeatureFocus) {
  const files = new Set(focus.focusFiles);
  const areas = new Set(focus.focusAreaIds);
  const seeds = map.features.filter(f =>
    f.featureId === focus.featureId ||
    f.evidence.some(e => files.has(e.reference.path)) ||
    f.pages.some(p => p.state === "linked" && areas.has(p.pageId)),
  );
  const direct = new Set(seeds.map(f => f.featureId));
  const domains = new Set(seeds.map(f => f.domainId));
  const successors = new Set(seeds.flatMap(f =>
    f.handsOverTo.flatMap(h => "projectId" in h ? [] : [h.featureId]),
  ));
  const rank = (f: Feature) => {
    if (f.featureId === focus.featureId) return 4;
    if (direct.has(f.featureId)) return 3;
    if (successors.has(f.featureId) ||
      f.handsOverTo.some(h => !("projectId" in h) && direct.has(h.featureId))) return 2;
    return f.domainId && domains.has(f.domainId) ? 1 : 0;
  };
  // Stable sort makes rotation a tie breaker only. Never rotate a named
  // target behind a neighbour or a match behind an unrelated Feature.
  const start = map.features.findIndex(f => f.featureId === focus.rotateAfter) + 1;
  return [...map.features.slice(start), ...map.features.slice(0, start)]
    .map(f => {
      const entry = briefFeature(f);
      const pending = entry.pagesToWrite.length + entry.chartsToWrite.length > 0;
      return { entry, pending, score: rank(f) * 2 + Number(pending) };
    })
    .sort((a, b) => b.score - a.score);
}

/** Charge the exact JSON fields used in Planning, including escaped strings. */
export function buildFeatureBrief(map: FeatureMap, charBudget: number, focus: FeatureFocus = {}): FeatureBrief {
  const features: BriefFeature[] = [];
  const unknowns: string[] = [];
  let remaining = charBudget - JSON.stringify({ features, featureMapUnknowns: unknowns }).length;
  const include = <T>(items: T[], entry: T) => {
    const cost = JSON.stringify(entry).length + Number(items.length > 0);
    if (cost > remaining) return false;
    items.push(entry);
    remaining -= cost;
    return true;
  };
  let targetOmitted: FeatureBrief["targetOmitted"] = focus.featureId ? "missing" : undefined;
  let omittedPending = 0;
  let nextAfter: string | undefined;
  for (const { entry, pending } of rankedFeatures(map, focus)) {
    const fits = include(features, entry);
    if (entry.id === focus.featureId) targetOmitted = fits ? undefined : "budget";
    if (!pending) continue;
    if (fits) nextAfter = entry.id;
    else omittedPending++;
  }
  for (const unknown of map.unknowns) include(unknowns, unknown);
  return {
    features, unknowns, omitted: map.features.length - features.length, omittedPending,
    omittedUnknowns: map.unknowns.length - unknowns.length,
    ...(targetOmitted ? { targetOmitted } : {}),
    ...(omittedPending && nextAfter ? { nextAfter } : {}),
  };
}
