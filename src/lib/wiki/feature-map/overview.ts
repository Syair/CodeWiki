/**
 * The Feature map's overview: every **Hand-over** path of the map in one
 * diagram. Each Feature that has a hand-over is a box, framed by its
 * top-level Feature domain, and every hand-over between two Features is an
 * arrow of its own. A Feature domain's Features with no hand-over are one
 * "+N" box in its frame, so every Feature is somewhere on it.
 *
 * Selecting a Feature lights the whole path through it: every Feature it
 * leads to and every Feature that leads to it, at any distance, and the
 * arrows on those paths ({@link pathThrough}).
 *
 * Derived from the map on every ask, in the map's order, and stored
 * nowhere. Free of Node imports.
 */

import { chartMarkOf, topGroups, type DomainKey } from "./layers";
import { ALL_LINKS_LIVE, type LinkStates } from "./link-states";
import { featureNodeId, handOversOf, type FeatureBox, type HandOverPair } from "./flow";
import type { FeatureMap } from "./schema";

/** One top-level Feature domain's frame. */
export type OverviewFrame = {
  key: DomainKey;
  name: string;
  /** Its Features at any depth that a hand-over joins, in the map's order. */
  features: FeatureBox[];
  /** Its Features with no hand-over, in the map's order: one "+N" box. */
  alone: FeatureBox[];
};

/** One hand-over, drawn from one Feature's box to the other's. */
export type OverviewArrow = { id: string; from: string; to: string; handOver: HandOverPair };

export type OverviewFlow = { frames: OverviewFrame[]; arrows: OverviewArrow[] };

export const frameNodeId = (key: string) => `frame:${key}`;
export const aloneNodeId = (key: string) => `alone:${key}`;

export function overviewFlow(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): OverviewFlow {
  const handOvers = handOversOf(map);
  const joined = new Set(handOvers.flatMap(({ from, to }) => [from.featureId as string, to.featureId as string]));
  const frames = topGroups(map).map((domain): OverviewFrame => {
    const boxes = domain.features.map((feature): FeatureBox => ({
      featureId: feature.featureId, name: feature.name, chart: chartMarkOf(feature, states),
    }));
    return {
      key: domain.key,
      name: domain.name,
      features: boxes.filter((box) => joined.has(box.featureId)),
      alone: boxes.filter((box) => !joined.has(box.featureId)),
    };
  });
  return {
    frames,
    arrows: handOvers.map((handOver, index) => ({
      id: `hand-over:${index}`,
      from: featureNodeId(handOver.from.featureId),
      to: featureNodeId(handOver.to.featureId),
      handOver,
    })),
  };
}

/**
 * Every box and arrow on a path through `featureId`: what it leads to and
 * what leads to it, at any distance, the Feature itself included. An arrow
 * is on such a path when both its ends lead to the Feature, or both are led
 * to from it; an arrow between two Features that merely sit on either side
 * is not.
 */
export function pathThrough(flow: Pick<OverviewFlow, "arrows">, featureId: string): { boxes: Set<string>; arrows: Set<string> } {
  return pathThroughBox(flow.arrows, featureNodeId(featureId));
}

/** {@link pathThrough} for any diagram whose arrows join boxes by id: every box and arrow on a path through `start`. */
export function pathThroughBox(
  edges: readonly { id: string; from: string; to: string }[],
  start: string,
): { boxes: Set<string>; arrows: Set<string> } {
  const reach = (forward: boolean): Set<string> => {
    const next = new Map<string, string[]>();
    for (const { from, to } of edges) {
      const here = forward ? from : to;
      const there = forward ? to : from;
      const adjacent = next.get(here);
      if (adjacent) adjacent.push(there);
      else next.set(here, [there]);
    }
    // Set iteration visits new entries in insertion order: breadth first,
    // even with cycles, without scanning the entire map for each box.
    const seen = new Set<string>([start]);
    for (const at of seen) {
      for (const there of next.get(at) ?? []) seen.add(there);
    }
    return seen;
  };
  const after = reach(true);
  const before = reach(false);
  const arrows = new Set(
    edges
      .filter((arrow) => (after.has(arrow.from) && after.has(arrow.to)) || (before.has(arrow.from) && before.has(arrow.to)))
      .map((arrow) => arrow.id),
  );
  return { boxes: new Set([...after, ...before]), arrows };
}
