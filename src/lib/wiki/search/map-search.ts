/**
 * Search over the Feature map and the State charts: Features, and every
 * State chart a Page of the wiki holds.
 *
 * Each part of an entry's text names the field it is (`ranked-search.ts`),
 * so the palette ranks a Feature and a chart against the Pages by one rule.
 * {@link searchMap} is the plain term match over the index alone, with no
 * ranking. No query reaches an Agent.
 *
 * The index is small (a map's text, and its charts' models), so it ships
 * whole once per palette open and is matched in the browser, as the Page
 * metadata index is. Free of Node imports for that reason.
 */

import { foldCase } from "@/lib/util/text-fold";
import type { CandidateField } from "./ranked-search";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import {
  featureWikiUrl,
  stateChartWikiUrl,
  type ChartFocus,
} from "@/lib/wiki/placement/reader-url";

/** One piece of an entry's text, the field it is, and where a match in it lands. */
type SearchPart<Target> = { field: CandidateField; text: string; target: Target };

export type FeatureSearchEntry = {
  featureId: FeatureId;
  name: string;
  /** Project-relative. */
  url: string;
  /** The name, the goal, the boundary and each non-goal, in that order. */
  parts: SearchPart<null>[];
};

export type ChartSearchEntry = {
  ownerPageId: PageId;
  ownerTitle: string;
  chartId: string;
  task: string;
  /**
   * The task, the actor, each state and each transition. A state's or a
   * transition's part carries the URL that focuses it.
   */
  parts: SearchPart<{ focus: ChartFocus | null; url: string }>[];
};

export type MapSearchIndex = {
  features: FeatureSearchEntry[];
  charts: ChartSearchEntry[];
  unreadableMap?: boolean;
  skippedChartPages?: number;
};

/** An index with nothing in it: what a wiki with no readable Feature map has. */
export const EMPTY_MAP_SEARCH_INDEX: MapSearchIndex = { features: [], charts: [] };

export type FeatureHit = {
  kind: "feature";
  featureId: FeatureId;
  title: string;
  snippet: string;
  url: string;
};

export type ChartHit = {
  kind: "state-chart";
  ownerPageId: PageId;
  chartId: string;
  title: string;
  ownerTitle: string;
  snippet: string;
  /** The state or transition whose text matched, when one did. */
  focus: ChartFocus | null;
  url: string;
};

/** A State chart as the index is built from it: read out of its owner Page. */
export type IndexedChart = { owner: { id: PageId; title: string }; model: StateChartModel };

/**
 * The searchable text of a Feature map and of the wiki's State charts.
 * `charts` holds each chart once, keyed by its owner Page id and chart id,
 * whether or not a Feature links it. A null `map` (none, or one that cannot
 * be read) has no Feature to find.
 */
export function buildMapSearchIndex(map: FeatureMap | null, charts: readonly IndexedChart[]): MapSearchIndex {
  const features = (map?.features ?? []).map(
    (feature): FeatureSearchEntry => ({
      featureId: feature.featureId,
      name: feature.name,
      url: featureWikiUrl(feature),
      parts: [
        { field: "title", text: feature.name, target: null },
        { field: "primary", text: feature.userGoal, target: null },
        { field: "primary", text: feature.boundary, target: null },
        ...feature.nonGoals.map((text) => ({ field: "body" as const, text, target: null })),
      ],
    }),
  );

  const chartEntries = charts.map(({ owner, model }): ChartSearchEntry => {
    const at = (focus: ChartFocus | null) => ({
      focus,
      url: stateChartWikiUrl(owner, model.id, focus ? { focus } : {}),
    });
    return {
      ownerPageId: owner.id,
      ownerTitle: owner.title,
      chartId: model.id,
      task: model.task,
      parts: [
        { field: "title", text: model.task, target: at(null) },
        { field: "body", text: model.actor, target: at(null) },
        ...model.states.map((state) => ({
          field: "primary" as const,
          text: state.label,
          target: at({ kind: "state", id: state.id }),
        })),
        // One part per transition, so a query split between its event and
        // its effect still lands on it.
        ...model.transitions.map((transition) => ({
          field: "primary" as const,
          text: [transition.event, transition.guard, transition.effect].filter(Boolean).join(" · "),
          target: at({ kind: "transition", id: transition.id }),
        })),
      ],
    };
  });

  return { features, charts: chartEntries };
}

/** The whitespace-separated terms of a query, folded as the text is. */
export function mapSearchTokens(query: string): string[] {
  return foldCase(query).split(/\s+/).filter(Boolean);
}

/**
 * The part a match lands on: every term must appear somewhere in the entry,
 * and the part that holds the most of them is where the reader is sent. The
 * first such part wins a tie, so a match in the title beats one further in.
 * Null when a term appears nowhere.
 */
function bestPart<Target>(
  parts: readonly SearchPart<Target>[],
  tokens: readonly string[],
): SearchPart<Target> | null {
  const folded = parts.map((part) => foldCase(part.text));
  if (!tokens.every((token) => folded.some((text) => text.includes(token)))) return null;
  let best = -1;
  let bestCount = 0;
  folded.forEach((text, index) => {
    const count = tokens.filter((token) => text.includes(token)).length;
    if (count > bestCount) {
      best = index;
      bestCount = count;
    }
  });
  return parts[best] ?? null;
}

/**
 * The Features and State charts every term of `query` appears in, each in
 * the map's order. An empty query matches nothing: with no terms there is
 * nothing to land on.
 */
export function searchMap(
  index: MapSearchIndex,
  query: string,
): { features: FeatureHit[]; charts: ChartHit[] } {
  const tokens = mapSearchTokens(query);
  if (tokens.length === 0) return { features: [], charts: [] };

  const features = index.features.flatMap((entry): FeatureHit[] => {
    const part = bestPart(entry.parts, tokens);
    if (!part) return [];
    return [
      {
        kind: "feature",
        featureId: entry.featureId,
        title: entry.name,
        // A match in the name alone still gets a line of text: the goal.
        snippet: part.text === entry.name ? (entry.parts[1]?.text ?? "") : part.text,
        url: entry.url,
      },
    ];
  });

  const charts = index.charts.flatMap((entry): ChartHit[] => {
    const part = bestPart(entry.parts, tokens);
    if (!part) return [];
    return [
      {
        kind: "state-chart",
        ownerPageId: entry.ownerPageId,
        chartId: entry.chartId,
        title: entry.task,
        ownerTitle: entry.ownerTitle,
        snippet: part.text,
        focus: part.target.focus,
        url: part.target.url,
      },
    ];
  });

  return { features, charts };
}
