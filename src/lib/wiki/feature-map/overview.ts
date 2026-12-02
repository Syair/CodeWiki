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

import { appLayer, chartMarkOf, type DomainKey } from "./layers";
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
  const byId = new Map(map.features.map((feature) => [feature.featureId as string, feature]));
  const frames = appLayer(map, states).domains.map((domain): OverviewFrame => {
    const boxes = domain.featureIds.map((featureId): FeatureBox => {
      const feature = byId.get(featureId)!;
      return { featureId, name: feature.name, chart: chartMarkOf(feature, states) };
    });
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
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.shift()!;
      for (const arrow of edges) {
        const [here, there] = forward ? [arrow.from, arrow.to] : [arrow.to, arrow.from];
        if (here === at && !seen.has(there)) {
          seen.add(there);
          queue.push(there);
        }
      }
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
