/**
 * Bounded wiki context for lifecycle-aware Planning.
 *
 * The Routing map is authoritative for identity and duplicate checks, but can
 * grow without bound. This pure Module turns it into a stable, hierarchy-aware
 * brief: all structural Pages, then Pages related to the current source/Area,
 * then the remaining corpus until the serialized character budget is full.
 */

import { buildFeatureBrief, type FeatureBrief, type FeatureFocus } from "@/lib/wiki/feature-map/brief";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { roleOf } from "@/lib/wiki/page/schema";
import type { RoutingMap, RoutingMapEntry } from "@/lib/wiki/store/routing-map";
import { forestNavigator } from "@/lib/wiki/page/navigation-forest";
import { nearbyPageOf, type NearbyPage } from "./nearby-page";

const DEFAULT_PLANNING_BRIEF_BUDGET = 32_000;

/**
 * The share of the budget the Feature map may take when the wiki has one.
 * The Pages keep the rest: they are what a duplicate is checked against.
 */
const FEATURE_SHARE = 1 / 3;

/** The brief and a Planning slice describe the same wiki in the same shape. */
type PlanningBriefPage = NearbyPage;

export type PlanningBrief = {
  pages: PlanningBriefPage[];
  totalPages: number;
  includedPages: number;
  truncated: boolean;
  /**
   * The wiki's Features, when it has a Feature map: what each already has
   * and what it is waiting for, so a proposed Page can name the Feature it
   * documents and no one proposes a Page or a State chart that exists.
   */
  features?: FeatureBrief;
  rotateAfter?: string;
  text: string;
};

/**
 * The Feature map a brief is built with, or null when the wiki has none it
 * can read. A map that is damaged or from another version is no reason to
 * stop Planning: the brief then carries the Pages alone.
 */
export async function briefFeatureMap(wikiDir: string): Promise<FeatureMap | null> {
  try {
    const load = await loadFeatureMap(wikiDir);
    return load.status === "ok" ? load.map : null;
  } catch {
    return null;
  }
}

function orderedCandidates(input: {
  map: RoutingMap;
  focusFiles?: readonly string[];
  focusAreaIds?: readonly string[];
}): RoutingMapEntry[] {
  const { map } = input;
  const forest = forestNavigator(map.pages);
  const structural = map.pages
    .filter((page) => roleOf(page) !== "content")
    .sort((a, b) => a.id.localeCompare(b.id));

  const focusIds = new Set(input.focusAreaIds ?? []);
  for (const file of input.focusFiles ?? []) {
    for (const id of map.byFile[file] ?? []) focusIds.add(id);
  }
  // Keep focused Pages intelligible by including their ancestor chain. The walk
  // is the shared cycle-safe one (COD-199): a self-parented or looping Page is
  // ordinary corrupt input here, and must degrade rather than hang the whole
  // Planning start.
  for (const id of [...focusIds]) {
    for (const ancestor of forest.ancestors(id)) focusIds.add(ancestor.id);
  }

  const focused = map.pages
    .filter((page) => focusIds.has(page.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const remaining = [...map.pages].sort(
    (a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
  );

  const seen = new Set<string>();
  return [...structural, ...focused, ...remaining].filter((page) => {
    if (seen.has(page.id)) return false;
    seen.add(page.id);
    return true;
  });
}

export function buildPlanningBrief(input: FeatureFocus & {
  map: RoutingMap;
  charBudget?: number;
  /** The wiki's Feature map, when it has one ({@link briefFeatureMap}). */
  featureMap?: FeatureMap | null;
}): PlanningBrief {
  const budget = Math.max(256, Math.floor(input.charBudget ?? DEFAULT_PLANNING_BRIEF_BUDGET));
  const features =
    input.featureMap && input.featureMap.features.length > 0
      ? buildFeatureBrief(input.featureMap, Math.floor(budget * FEATURE_SHARE), input)
      : undefined;
  const featureText = features
    ? { features: features.features, featureMapUnknowns: features.unknowns }
    : {};
  const serialized = (pages: PlanningBriefPage[]) => JSON.stringify({ pages, ...featureText });
  const pages: PlanningBriefPage[] = [];
  for (const page of orderedCandidates(input)) {
    const candidate = [...pages, nearbyPageOf(page)];
    if (serialized(candidate).length > budget) break;
    pages.push(candidate[candidate.length - 1]);
  }
  return {
    pages,
    totalPages: input.map.pages.length,
    includedPages: pages.length,
    truncated: pages.length < input.map.pages.length,
    ...(features ? { features } : {}),
    ...(input.rotateAfter ? { rotateAfter: input.rotateAfter } : {}),
    text: serialized(pages),
  };
}
