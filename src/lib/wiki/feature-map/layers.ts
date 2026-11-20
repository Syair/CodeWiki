/**
 * The Feature map as its drawn view shows it, one layer at a time: the app
 * as its top-level Feature domains, then one Feature domain as its Features.
 * A reader never sees every Feature at once; each layer holds what the one
 * above it named, and the lines of a layer are the relations of
 * `relations.ts` between what that layer shows.
 *
 * Derived from one valid {@link FeatureMap} on every ask, in the file's
 * order, and stored nowhere. Free of Node imports.
 */

import type { FeatureDomainId } from "./id";
import {
  chartLinksOf,
  countFeatures,
  outlineFeatureMap,
  type FeatureDomainNode,
} from "./outline";
import {
  RELATION_KINDS,
  relateFeatures,
  strongestKind,
  type FeatureRelation,
  type FeatureRelationKind,
} from "./relations";
import type { Feature, FeatureDomain, FeatureMap } from "./schema";

/**
 * Where the Features of no Feature domain stand on the drawn map. They are
 * Features all the same, so the first layer needs a place for them; the word
 * is no minted id, so it can never be mistaken for a Feature domain's.
 */
export const NO_DOMAIN = "none";
export type DomainKey = FeatureDomainId | typeof NO_DOMAIN;

/** What a Feature's State chart mark says: it links one, or it waits for one to be written. */
export type ChartMark = "linked" | "waiting" | null;

export function chartMarkOf(feature: Feature): ChartMark {
  if (chartLinksOf(feature).length > 0) return "linked";
  const { stateCharts } = feature;
  return stateCharts.applicability === "applicable" && stateCharts.links.length > 0 ? "waiting" : null;
}

function featuresIn(node: FeatureDomainNode): Feature[] {
  return [...node.features, ...node.children.flatMap(featuresIn)];
}

function withStateChart(features: readonly Feature[]): number {
  return features.filter((feature) => chartLinksOf(feature).length > 0).length;
}

/** A group of Features drawn as one node: a Feature domain, or the Features of none. */
export type DomainSummary = {
  key: DomainKey;
  name: string;
  /** Its Features, at any depth. */
  features: number;
  /** How many of them link a State chart. */
  withStateChart: number;
};

/** A line between two nodes of a layer, as indices into the layer's nodes, `a` before `b`. */
export type LayerLine = {
  a: number;
  b: number;
  /** How many pairs of Features the line stands for. */
  count: number;
  /** The strongest kind among them: what the line is drawn as. */
  kind: FeatureRelationKind;
};

export type AppLayer = {
  /** The top-level Feature domains in the file's order, then the Features of none when there are any. */
  domains: DomainSummary[];
  lines: LayerLine[];
};

const NO_DOMAIN_NAME = "Not in a Feature domain";

/**
 * Join the relations into lines between nodes. `nodeOf` says which node of
 * the layer a Feature is drawn in, or null when the layer does not show it;
 * a relation inside one node is no line.
 */
function linesBetween(
  relations: readonly FeatureRelation[],
  nodeOf: (feature: Feature) => number | null,
  joins: (a: number, b: number) => boolean = () => true,
): LayerLine[] {
  const lines = new Map<string, LayerLine>();
  for (const relation of relations) {
    const [from, to] = [nodeOf(relation.a), nodeOf(relation.b)];
    if (from === null || to === null || from === to) continue;
    const [a, b] = from < to ? [from, to] : [to, from];
    if (!joins(a, b)) continue;
    const kind = strongestKind(relation);
    const key = `${a} ${b}`;
    const line = lines.get(key);
    if (!line) lines.set(key, { a, b, count: 1, kind });
    else {
      line.count += 1;
      if (RELATION_KINDS.indexOf(kind) < RELATION_KINDS.indexOf(line.kind)) line.kind = kind;
    }
  }
  return [...lines.values()].sort((x, y) => x.a - y.a || x.b - y.b);
}

/** The first layer: the app as its top-level Feature domains, and how many relations cross between them. */
export function appLayer(map: FeatureMap): AppLayer {
  const { roots, ungrouped } = outlineFeatureMap(map);
  const groups = roots.map((node) => ({
    summary: { key: node.domain.domainId as DomainKey, name: node.domain.name },
    features: featuresIn(node),
  }));
  if (ungrouped.length > 0) {
    groups.push({ summary: { key: NO_DOMAIN, name: NO_DOMAIN_NAME }, features: ungrouped });
  }

  const nodeOfFeature = new Map<string, number>();
  groups.forEach(({ features }, index) => {
    for (const feature of features) nodeOfFeature.set(feature.featureId, index);
  });

  return {
    domains: groups.map(({ summary, features }) => ({
      ...summary,
      features: features.length,
      withStateChart: withStateChart(features),
    })),
    lines: linesBetween(relateFeatures(map), (feature) => nodeOfFeature.get(feature.featureId) ?? null),
  };
}

export type DomainLayerNode =
  /** A Feature that sits directly in the Feature domain. */
  | { kind: "feature"; feature: Feature; chart: ChartMark }
  /** A Feature domain nested in it, drawn closed: a click opens it as a layer of its own. */
  | { kind: "domain"; domain: DomainSummary }
  /**
   * A Feature of another Feature domain that relates to one of this layer's
   * Features. `domain` is the Feature domain it sits in, null for none.
   */
  | { kind: "outside"; feature: Feature; chart: ChartMark; domain: FeatureDomain | null };

export type DomainLayer = {
  key: DomainKey;
  name: string;
  /** The Feature domains around this one, outermost first, itself excluded. */
  ancestors: FeatureDomain[];
  /** Its Features, then its nested Feature domains, then the related Features from outside. */
  nodes: DomainLayerNode[];
  lines: LayerLine[];
};

function findNode(nodes: readonly FeatureDomainNode[], domainId: string): FeatureDomainNode | null {
  for (const node of nodes) {
    if (node.domain.domainId === domainId) return node;
    const inside = findNode(node.children, domainId);
    if (inside) return inside;
  }
  return null;
}

/**
 * The second layer: one Feature domain as its Features, with the Features
 * of other Feature domains that relate to them. Null for a key the map does
 * not hold, and for {@link NO_DOMAIN} in a map whose Features are all grouped.
 */
export function domainLayer(map: FeatureMap, key: DomainKey): DomainLayer | null {
  const { roots, ungrouped } = outlineFeatureMap(map);
  const node = key === NO_DOMAIN ? null : findNode(roots, key);
  if (key === NO_DOMAIN ? ungrouped.length === 0 : node === null) return null;

  const own = node ? node.features : ungrouped;
  const children = node ? node.children : [];
  const inside: DomainLayerNode[] = [
    ...own.map((feature): DomainLayerNode => ({ kind: "feature", feature, chart: chartMarkOf(feature) })),
    ...children.map(
      (child): DomainLayerNode => ({
        kind: "domain",
        domain: {
          key: child.domain.domainId,
          name: child.domain.name,
          features: countFeatures(child),
          withStateChart: withStateChart(featuresIn(child)),
        },
      }),
    ),
  ];

  const nodeOfFeature = new Map<string, number>();
  own.forEach((feature, index) => nodeOfFeature.set(feature.featureId, index));
  children.forEach((child, index) => {
    for (const feature of featuresIn(child)) nodeOfFeature.set(feature.featureId, own.length + index);
  });

  // A Feature from outside stands at the side only for a Feature of this
  // layer itself. One that relates to a nested Feature domain's Feature is
  // found on that Feature domain's own layer.
  const relations = relateFeatures(map);
  const ownIds = new Set(own.map((feature) => feature.featureId));
  const outsideIds = new Set<string>();
  for (const { a, b } of relations) {
    for (const [here, there] of [[a, b], [b, a]] as const) {
      if (ownIds.has(here.featureId) && !nodeOfFeature.has(there.featureId)) {
        outsideIds.add(there.featureId);
      }
    }
  }
  const domainsById = new Map(map.featureDomains.map((domain) => [domain.domainId, domain]));
  const outside = map.features
    .filter((feature) => outsideIds.has(feature.featureId))
    .map((feature, index): DomainLayerNode => {
      nodeOfFeature.set(feature.featureId, inside.length + index);
      return {
        kind: "outside",
        feature,
        chart: chartMarkOf(feature),
        domain: feature.domainId === null ? null : (domainsById.get(feature.domainId) ?? null),
      };
    });

  const ancestors: FeatureDomain[] = [];
  for (let at = node?.domain.parentDomainId ?? null; at !== null; ) {
    const domain = domainsById.get(at);
    if (!domain) break;
    ancestors.unshift(domain);
    at = domain.parentDomainId;
  }

  return {
    key,
    name: node ? node.domain.name : NO_DOMAIN_NAME,
    ancestors,
    nodes: [...inside, ...outside],
    lines: linesBetween(
      relations,
      (feature) => nodeOfFeature.get(feature.featureId) ?? null,
      // Two Features from outside relate on their own layers, not on this one,
      // and an outside Feature joins a Feature here, never a nested Feature domain.
      (a, b) => a < own.length || b < inside.length,
    ),
  };
}
