/**
 * Bounded wiki context for lifecycle-aware Planning.
 *
 * The Routing map is authoritative for identity and duplicate checks, but can
 * grow without bound. This pure Module turns it into a stable, hierarchy-aware
 * brief: all structural Pages, then Pages related to the current source/Area,
 * then the remaining corpus until the serialized character budget is full.
 */

import type { Role } from "./schema";
import { roleOf } from "./schema";
import type { RoutingMap, RoutingMapEntry } from "./routing-map";
import { forestNavigator } from "./navigation-forest";

export const DEFAULT_PLANNING_BRIEF_BUDGET = 32_000;

export type PlanningBriefPage = {
  id: string;
  title: string;
  type: RoutingMapEntry["type"];
  role: Role;
  parent: string | null;
  purpose: string;
};

export type PlanningBrief = {
  pages: PlanningBriefPage[];
  totalPages: number;
  includedPages: number;
  truncated: boolean;
  text: string;
};

function briefPage(page: RoutingMapEntry): PlanningBriefPage {
  return {
    id: page.id,
    title: page.title,
    type: page.type,
    role: roleOf(page),
    parent: page.parent,
    purpose: page.purpose,
  };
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
  // ordinary corrupt input here, and this loop used to hang the whole Planning
  // start on it rather than degrade.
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

export function buildPlanningBrief(input: {
  map: RoutingMap;
  focusFiles?: readonly string[];
  focusAreaIds?: readonly string[];
  charBudget?: number;
}): PlanningBrief {
  const budget = Math.max(256, Math.floor(input.charBudget ?? DEFAULT_PLANNING_BRIEF_BUDGET));
  const pages: PlanningBriefPage[] = [];
  for (const page of orderedCandidates(input)) {
    const candidate = [...pages, briefPage(page)];
    if (JSON.stringify(candidate).length > budget) break;
    pages.push(candidate[candidate.length - 1]);
  }
  const text = JSON.stringify({ pages });
  return {
    pages,
    totalPages: input.map.pages.length,
    includedPages: pages.length,
    truncated: pages.length < input.map.pages.length,
    text,
  };
}
