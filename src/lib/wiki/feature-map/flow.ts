/**
 * The Feature map as a flow of **Hand-over**s: what each level of the
 * diagram draws, before any geometry. An arrow is a hand-over and nothing
 * else: it points from the Feature the user finishes to the Feature they go
 * on with. The other relations of `relations.ts` have no direction and stay
 * in words.
 *
 * - The first level is the app's top-level Feature domains as boxes. An
 *   arrow between two boxes stands for every hand-over from one to the other.
 * - The second level is one Feature domain's Features. A hand-over inside it
 *   joins two Feature boxes; one to or from another Feature domain joins a
 *   Feature box to that domain's box, at the edge. Hand-overs that join the
 *   same two boxes the same way share one arrow. A Feature with no hand-over
 *   is drawn as no box: the view lists it apart.
 *
 * A hand-over to another project's Feature is not drawn: this map holds only
 * one end of it. Derived on every ask and stored nowhere, in the map's
 * order, so two loads of one map draw the same. Free of Node imports.
 */

import type { FeatureId } from "./id";
import { appLayer, chartMarkOf, domainLayer, NO_DOMAIN, type ChartMark, type DomainKey } from "./layers";
import { ALL_LINKS_LIVE, type LinkStates } from "./link-states";
import type { HandOverEnd } from "./relations";
import type { FeatureDomain, FeatureMap } from "./schema";

/** One hand-over: the user who finishes `from` goes on with `to`. */
export type HandOverPair = { from: HandOverEnd; to: HandOverEnd };

/** Every hand-over between two Features of `map`, in the map's order. */
export function handOversOf(map: FeatureMap): HandOverPair[] {
  const byId = new Map(map.features.map((feature) => [feature.featureId as string, feature]));
  return map.features.flatMap((feature) =>
    feature.handsOverTo.flatMap((entry): HandOverPair[] => {
      if ("projectId" in entry) return [];
      const to = byId.get(entry.featureId);
      if (!to || to.featureId === feature.featureId) return [];
      return [
        {
          from: { featureId: feature.featureId, name: feature.name },
          to: { featureId: to.featureId, name: to.name },
        },
      ];
    }),
  );
}

/** A Feature domain's box on the first level. */
export type DomainBox = {
  key: DomainKey;
  name: string;
  features: number;
  /** Hand-overs whose two Features are both in it, at any depth. */
  handOversInside: number;
  /** Its Features that link a State chart a Page holds now. */
  withStateChart: number;
};

/** Every hand-over from the Features of one first-level box to those of another. */
export type DomainArrow = {
  id: string;
  from: DomainKey;
  to: DomainKey;
  /** In the map's order; never empty. */
  handOvers: HandOverPair[];
};

export type AppFlow = { domains: DomainBox[]; arrows: DomainArrow[] };

/** The first level's boxes, and the Feature domain each Feature's box is in. */
function firstLevel(map: FeatureMap, states: LinkStates) {
  const { domains } = appLayer(map, states);
  const groupOf = new Map<string, DomainKey>();
  for (const domain of domains) {
    for (const featureId of domain.featureIds) groupOf.set(featureId, domain.key);
  }
  return { domains, groupOf };
}

/** The first level: the app's top-level Feature domains, and the hand-overs between them. */
export function appFlow(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): AppFlow {
  const { domains, groupOf } = firstLevel(map, states);
  const inside = new Map<DomainKey, number>();
  const arrows = new Map<string, DomainArrow>();
  for (const handOver of handOversOf(map)) {
    const from = groupOf.get(handOver.from.featureId);
    const to = groupOf.get(handOver.to.featureId);
    if (from === undefined || to === undefined) continue;
    if (from === to) {
      inside.set(from, (inside.get(from) ?? 0) + 1);
      continue;
    }
    const id = `${from}>${to}`;
    const arrow = arrows.get(id);
    if (arrow) arrow.handOvers.push(handOver);
    else arrows.set(id, { id, from, to, handOvers: [handOver] });
  }
  return {
    domains: domains.map((domain) => ({
      key: domain.key,
      name: domain.name,
      features: domain.features,
      handOversInside: inside.get(domain.key) ?? 0,
      withStateChart: domain.withStateChart,
    })),
    arrows: [...arrows.values()],
  };
}

/** A Feature's box: its name only, and whether it links a State chart. */
export type FeatureBox = { featureId: FeatureId; name: string; chart: ChartMark };

/** A box of the second level: one of the open Feature domain's Features, or another Feature domain at the edge. */
export type FlowNode = { kind: "feature"; id: string; feature: FeatureBox } | { kind: "domain"; id: string; key: DomainKey; name: string };

export const featureNodeId = (featureId: string) => `feature:${featureId}`;
export const domainNodeId = (key: string) => `domain:${key}`;

/** Every hand-over from one box of the second level to another. */
export type FlowArrow = {
  id: string;
  from: string;
  to: string;
  /** In the map's order; never empty. */
  handOvers: HandOverPair[];
  /** True when one end is another Feature domain's box: the arrow is then labelled with the Feature at that end. */
  crosses: boolean;
};

export type DomainFlow = {
  key: DomainKey;
  name: string;
  /** The Feature domains around it, outermost first. */
  ancestors: FeatureDomain[];
  /** Its Features at any depth that a drawn hand-over joins, in the map's order. */
  features: FeatureBox[];
  /** Its Features at any depth with no hand-over in this map, in the map's order. */
  alone: FeatureBox[];
  /** The other Feature domains a hand-over reaches, either way, in the first level's order. */
  others: { key: DomainKey; name: string }[];
  arrows: FlowArrow[];
};

/**
 * The second level: one Feature domain's Features and the hand-overs that
 * touch them. Null for a key the map does not hold, as {@link domainLayer}.
 */
export function domainFlow(map: FeatureMap, key: DomainKey, states: LinkStates = ALL_LINKS_LIVE): DomainFlow | null {
  const layer = domainLayer(map, key, states);
  if (!layer) return null;
  const { domains, groupOf } = firstLevel(map, states);
  const insideIds = new Set<string>([
    ...layer.features.map(({ feature }) => feature.featureId),
    ...layer.children.flatMap((child) => child.featureIds),
  ]);
  const nodeOf = (featureId: string): string | null => {
    if (insideIds.has(featureId)) return featureNodeId(featureId);
    const group = groupOf.get(featureId);
    // Another Feature domain of the same first-level box (a nested one is open) is reached through that box.
    return group === undefined ? null : domainNodeId(group);
  };

  const joined = new Set<string>();
  const reached = new Set<string>();
  const arrows = new Map<string, FlowArrow>();
  for (const handOver of handOversOf(map)) {
    const [fromIn, toIn] = [insideIds.has(handOver.from.featureId), insideIds.has(handOver.to.featureId)];
    if (!fromIn && !toIn) continue;
    const from = nodeOf(handOver.from.featureId);
    const to = nodeOf(handOver.to.featureId);
    if (from === null || to === null || from === to) continue;
    for (const [end, isIn] of [
      [handOver.from.featureId, fromIn],
      [handOver.to.featureId, toIn],
    ] as const) {
      if (isIn) joined.add(end);
      else reached.add(groupOf.get(end)!);
    }
    const id = `${from}>${to}`;
    const arrow = arrows.get(id);
    if (arrow) arrow.handOvers.push(handOver);
    else arrows.set(id, { id, from, to, handOvers: [handOver], crosses: !(fromIn && toIn) });
  }

  const order = new Map(map.features.map((feature, index) => [feature.featureId as string, index]));
  const inside = map.features
    .filter((feature) => insideIds.has(feature.featureId))
    .sort((a, b) => order.get(a.featureId)! - order.get(b.featureId)!)
    .map((feature): FeatureBox => ({ featureId: feature.featureId, name: feature.name, chart: chartMarkOf(feature, states) }));
  return {
    key: layer.key,
    name: layer.name,
    ancestors: layer.ancestors,
    features: inside.filter((feature) => joined.has(feature.featureId)),
    alone: inside.filter((feature) => !joined.has(feature.featureId)),
    others: domains
      .filter((domain) => reached.has(domain.key) && domain.key !== key)
      .map((domain) => ({ key: domain.key, name: domain.name })),
    arrows: [...arrows.values()],
  };
}

/** The keys of every Feature domain a second level can open, the Features of none included when there are any. */
export function openableDomains(map: FeatureMap): DomainKey[] {
  const keys: DomainKey[] = map.featureDomains.map((domain) => domain.domainId);
  if (map.features.some((feature) => feature.domainId === null)) keys.push(NO_DOMAIN);
  return keys;
}

/** The Feature at the far end of an arrow that crosses to another Feature domain, as its label names it. */
export function farEnd(arrow: Pick<FlowArrow, "from" | "handOvers">, pair: HandOverPair): HandOverEnd {
  return arrow.from.startsWith("domain:") ? pair.from : pair.to;
}
