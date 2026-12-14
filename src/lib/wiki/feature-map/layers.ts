/**
 * The Feature map as its view shows it, one level at a time: the app as its
 * top-level Feature domains, each naming its Features and the Feature
 * domains it relates to; then one Feature domain opened as its Features,
 * with what ties them together and what relates to them from outside. The
 * relations are those of `relations.ts`, said of what each level shows.
 *
 * Derived from one valid {@link FeatureMap} on every ask, in the file's
 * order, and stored nowhere. Nothing here is geometry, and two orders only
 * are not the map's: a card's first Features (most relations first, then
 * the map's order) and the ties (strongest kind, then more Features, then
 * the map's order), so two loads of one map show the same. Free of Node
 * imports.
 *
 * Each level reads the map's links through {@link LinkStates}: a card counts
 * only the Pages and State charts a link still leads to, and names the links
 * that need repair or are missing, so it says what the Feature's own level
 * says. A level given none reads every link as live.
 */

import type { FeatureDomainId, FeatureId } from "./id";
import {
  ALL_LINKS_LIVE,
  linkRepairOf,
  linksLiveChart,
  livePages,
  type LinkRepair,
  type LinkStates,
} from "./link-states";
import { outlineFeatureMap, type FeatureDomainNode } from "./outline";
import {
  RELATION_KINDS,
  relatedFeatures,
  relateFeatures,
  sharedThings,
  strongestKind,
  type FeatureRelation,
  type FeatureRelationKind,
  type FeatureRelationReason,
} from "./relations";
import type { Feature, FeatureDomain, FeatureMap } from "./schema";

/**
 * Where the Features of no Feature domain stand on the map. They are
 * Features all the same, so the first level needs a place for them; the word
 * is no minted id, so it can never be mistaken for a Feature domain's.
 */
export const NO_DOMAIN = "none";
export type DomainKey = FeatureDomainId | typeof NO_DOMAIN;

const NO_DOMAIN_NAME = "Not in a Feature domain";

/** How many Features a Feature domain's card names first, before the rest in small text. */
export const PEEK_SIZE = 3;

/**
 * What a Feature's State chart mark says: it links one its owner Page holds,
 * or it waits for one to be written. A chart link that leads nowhere is no
 * mark: the card names it as a link to repair ({@link LinkRepair}).
 */
export type ChartMark = "linked" | "waiting" | null;

export function chartMarkOf(feature: Feature, states: LinkStates = ALL_LINKS_LIVE): ChartMark {
  if (linksLiveChart(feature, states)) return "linked";
  const { stateCharts } = feature;
  return stateCharts.applicability === "applicable" && stateCharts.links.some((link) => link.state === "pending")
    ? "waiting"
    : null;
}

const rank = (kind: FeatureRelationKind) => RELATION_KINDS.indexOf(kind);
const stronger = (a: FeatureRelationKind, b: FeatureRelationKind) => (rank(b) < rank(a) ? b : a);

/** A Feature domain's Features at any depth, in the map's order. */
function featuresIn(map: FeatureMap, node: FeatureDomainNode): Feature[] {
  const collect = (at: FeatureDomainNode): Feature[] => [...at.features, ...at.children.flatMap(collect)];
  const inside = new Set(collect(node).map((feature) => feature.featureId));
  return map.features.filter((feature) => inside.has(feature.featureId));
}

export function withStateChart(features: readonly Feature[], states: LinkStates): number {
  return features.filter((feature) => linksLiveChart(feature, states)).length;
}

/** A Feature domain another one relates to: how many pairs of their Features relate, and the strongest kind. */
export type DomainNeighbour = { key: DomainKey; name: string; pairs: number; kind: FeatureRelationKind };

/** A group of Features shown as one card: a Feature domain, or the Features of none. */
export type DomainSummary = {
  key: DomainKey;
  name: string;
  /** Its Features, at any depth. */
  features: number;
  /** The ids of those Features, in the map's order. */
  featureIds: FeatureId[];
  /** How many of them link a State chart. */
  withStateChart: number;
  /**
   * The names of its {@link PEEK_SIZE} Features with the most relations,
   * most first; a tie keeps the map's order.
   */
  peek: string[];
  /** The names of every other Feature in it, in the map's order: with `peek`, every Feature it holds. */
  rest: string[];
  /** Pairs of its Features that relate to each other. */
  relationsInside: number;
  /** The other groups of the same level its Features relate to, in the level's order. */
  neighbours: DomainNeighbour[];
};

type Group = { key: DomainKey; name: string; features: Feature[] };

/** The groups of the first level: the top-level Feature domains in the file's order, then the Features of none. */
export function topGroups(map: FeatureMap): Group[] {
  const { roots, ungrouped } = outlineFeatureMap(map);
  const groups: Group[] = roots.map((node) => ({
    key: node.domain.domainId,
    name: node.domain.name,
    features: featuresIn(map, node),
  }));
  if (ungrouped.length > 0) groups.push({ key: NO_DOMAIN, name: NO_DOMAIN_NAME, features: ungrouped });
  return groups;
}

/** How many Features relate to each Feature, at any distance on the map. */
function relationCounts(relations: readonly FeatureRelation[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { a, b } of relations) {
    for (const end of [a, b]) counts.set(end.featureId, (counts.get(end.featureId) ?? 0) + 1);
  }
  return counts;
}

/** The pairs between `inside` and each group of `groups` it does not belong to, in the groups' order. */
function neighboursOf(
  inside: ReadonlySet<string>,
  self: DomainKey | null,
  groups: readonly Group[],
  relations: readonly FeatureRelation[],
): DomainNeighbour[] {
  const groupOf = new Map<string, number>();
  groups.forEach(({ features }, index) => {
    for (const feature of features) groupOf.set(feature.featureId, index);
  });
  const found = new Map<number, { pairs: number; kind: FeatureRelationKind }>();
  for (const relation of relations) {
    const [aIn, bIn] = [inside.has(relation.a.featureId), inside.has(relation.b.featureId)];
    if (aIn === bIn) continue;
    const there = groupOf.get((aIn ? relation.b : relation.a).featureId);
    if (there === undefined || groups[there]!.key === self) continue;
    const kind = strongestKind(relation);
    const entry = found.get(there);
    if (!entry) found.set(there, { pairs: 1, kind });
    else found.set(there, { pairs: entry.pairs + 1, kind: stronger(entry.kind, kind) });
  }
  return [...found.entries()]
    .sort(([x], [y]) => x - y)
    .map(([index, { pairs, kind }]) => ({ key: groups[index]!.key, name: groups[index]!.name, pairs, kind }));
}

function pairsInside(inside: ReadonlySet<string>, relations: readonly FeatureRelation[]): number {
  return relations.filter(({ a, b }) => inside.has(a.featureId) && inside.has(b.featureId)).length;
}

function summarize(
  group: Group,
  relations: readonly FeatureRelation[],
  counts: ReadonlyMap<string, number>,
  neighbours: DomainNeighbour[],
  states: LinkStates,
): DomainSummary {
  const { features } = group;
  // A stable sort: among Features with as many relations, the map's order stands.
  const ranked = [...features].sort(
    (x, y) => (counts.get(y.featureId) ?? 0) - (counts.get(x.featureId) ?? 0),
  );
  const peek = new Set(ranked.slice(0, PEEK_SIZE).map((feature) => feature.featureId));
  return {
    key: group.key,
    name: group.name,
    features: features.length,
    featureIds: features.map((feature) => feature.featureId),
    withStateChart: withStateChart(features, states),
    peek: ranked.slice(0, PEEK_SIZE).map((feature) => feature.name),
    rest: features.filter((feature) => !peek.has(feature.featureId)).map((feature) => feature.name),
    relationsInside: pairsInside(new Set(features.map((feature) => feature.featureId)), relations),
    neighbours,
  };
}

export type AppLayer = {
  /** The top-level Feature domains in the file's order, then the Features of none when there are any. */
  domains: DomainSummary[];
};

/** The first level: the app as its top-level Feature domains, each with its Features and its neighbours. */
export function appLayer(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): AppLayer {
  const relations = relateFeatures(map, states);
  const counts = relationCounts(relations);
  const groups = topGroups(map);
  return {
    domains: groups.map((group) =>
      summarize(
        group,
        relations,
        counts,
        neighboursOf(new Set(group.features.map((feature) => feature.featureId)), group.key, groups, relations),
        states,
      ),
    ),
  };
}

/** What the first level says of the whole map in one line. */
export type MapOrientation = {
  /** Features that relate to at least one other Feature. */
  related: number;
  /** Features that relate to none. */
  alone: number;
  /** The names of the Feature domains, in the map's order, none of whose Features relates to any Feature. */
  quietDomains: string[];
};

export function mapOrientation(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): MapOrientation {
  const counts = relationCounts(relateFeatures(map, states));
  const related = map.features.filter((feature) => counts.has(feature.featureId)).length;
  return {
    related,
    alone: map.features.length - related,
    quietDomains: topGroups(map)
      .filter(({ key, features }) => key !== NO_DOMAIN && features.length > 0)
      .filter(({ features }) => features.every((feature) => !counts.has(feature.featureId)))
      .map(({ name }) => name),
  };
}

/** One Feature of an open Feature domain, as its card shows it. */
export type DomainFeature = {
  feature: Feature;
  chart: ChartMark;
  /** The Pages it links that lead to a Page now, a pending link not counted. */
  pages: number;
  /** Its Page and State chart links that lead nowhere now. */
  repair: LinkRepair;
  /** How many Features relate to it, in any Feature domain. */
  related: number;
};

/** The other end of a relation, as one Feature sees it. */
export type RelatedEnd = {
  featureId: FeatureId;
  kind: FeatureRelationKind;
  /** Strongest kind first; never empty. */
  reasons: FeatureRelationReason[];
};

/** A Feature of another Feature domain that relates to Features of the open one. */
export type OutsideFeature = {
  feature: Feature;
  /** The Feature domain it sits in, null for none. */
  domain: FeatureDomain | null;
  /** The Features of the open Feature domain it relates to, in the map's order. */
  with: Feature[];
  /** The strongest kind among those pairs. */
  kind: FeatureRelationKind;
};

/**
 * What two or more Features of the open Feature domain share. Things shared
 * by exactly the same Features are one tie, named by its strongest thing.
 */
export type FeatureTie = {
  kind: FeatureRelationKind;
  /** Every thing the tie stands for, strongest kind first, then in the order the map names them. */
  reasons: FeatureRelationReason[];
  /** The Features of the open Feature domain that share them, in the map's order; two or more. */
  featureIds: FeatureId[];
  /** The Features of other Feature domains that share them too, in the map's order. */
  others: { feature: Feature; domain: FeatureDomain | null }[];
};

export type DomainLayer = {
  key: DomainKey;
  name: string;
  /** The Feature domains around this one, outermost first, itself excluded. */
  ancestors: FeatureDomain[];
  /** The card of the first level it opens under: itself, the outermost Feature domain around it, or {@link NO_DOMAIN}. */
  root: DomainKey;
  /** The Features that sit directly in it, in the map's order. */
  features: DomainFeature[];
  /** The Feature domains nested in it, each a card of its own that opens it. */
  children: DomainSummary[];
  /**
   * Its Features at any depth, as its card counts them; the counts below
   * are over the same Features, so the open panel says what its card said.
   */
  count: number;
  /** How many of its Features, at any depth, link a State chart. */
  withStateChart: number;
  /** Pairs of its Features, at any depth, that relate to each other. */
  relationsInside: number;
  /** For each of its Features, every Feature that relates to it, in the map's order. */
  relatedOf: Record<FeatureId, RelatedEnd[]>;
  /**
   * The Features outside it, nested Feature domains included in it, that
   * relate to the Features directly in it, in the map's order.
   */
  outside: OutsideFeature[];
  /** What its Features share, strongest kind first, then more Features first, then in the map's order. */
  ties: FeatureTie[];
  /** Its Features that relate to no Feature at all, in the map's order. */
  alone: FeatureId[];
  /** The other cards of the first level its Features relate to, in that level's order. */
  neighbours: DomainNeighbour[];
};

function findNode(nodes: readonly FeatureDomainNode[], domainId: string): FeatureDomainNode | null {
  for (const node of nodes) {
    if (node.domain.domainId === domainId) return node;
    const inside = findNode(node.children, domainId);
    if (inside) return inside;
  }
  return null;
}

/** Shared by the cards and the diagram. Only the cards need the full set of relations. */
export function domainMembership(map: FeatureMap, key: DomainKey) {
  const { roots, ungrouped } = outlineFeatureMap(map);
  const node = key === NO_DOMAIN ? null : findNode(roots, key);
  if (key === NO_DOMAIN ? ungrouped.length === 0 : node === null) return null;

  const domainsById = new Map(map.featureDomains.map((domain) => [domain.domainId, domain]));
  const ancestors: FeatureDomain[] = [];
  for (let at = node?.domain.parentDomainId ?? null; at !== null; ) {
    const domain = domainsById.get(at);
    if (!domain) break;
    ancestors.unshift(domain);
    at = domain.parentDomainId;
  }

  const own = node ? node.features : ungrouped;
  // Its Features at any depth: what its card counted, and never "in another Feature domain".
  const all = node ? featuresIn(map, node) : ungrouped;
  return { name: node ? node.domain.name : NO_DOMAIN_NAME, node, domainsById, ancestors, own, all };
}

/**
 * The second level: one Feature domain opened as its Features, with what
 * ties them together and the Features of other Feature domains that relate
 * to them. A nested Feature domain is a card of its own and opens the same
 * way; its Features stand outside this one. Null for a key the map does not
 * hold, and for {@link NO_DOMAIN} in a map whose Features are all grouped.
 */
export function domainLayer(
  map: FeatureMap,
  key: DomainKey,
  states: LinkStates = ALL_LINKS_LIVE,
): DomainLayer | null {
  const membership = domainMembership(map, key);
  if (!membership) return null;
  const { name, node, domainsById, ancestors, own, all } = membership;
  const domainOf = (feature: Feature) =>
    feature.domainId === null ? null : (domainsById.get(feature.domainId) ?? null);
  const ownIds = new Set<string>(own.map((feature) => feature.featureId));
  const allIds = new Set<string>(all.map((feature) => feature.featureId));
  const relations = relateFeatures(map, states);
  const counts = relationCounts(relations);
  const groups = topGroups(map);
  const root: DomainKey = node ? (ancestors[0]?.domainId ?? node.domain.domainId) : NO_DOMAIN;

  const relatedOf = Object.fromEntries(
    own.map((feature) => [
      feature.featureId,
      relatedFeatures(relations, feature).map(
        ({ feature: other, reasons }): RelatedEnd => ({
          featureId: other.featureId,
          kind: reasons[0]!.kind,
          reasons,
        }),
      ),
    ]),
  ) as Record<FeatureId, RelatedEnd[]>;

  const outsideOf = new Map<string, { with: Set<string>; kind: FeatureRelationKind }>();
  for (const relation of relations) {
    for (const [here, there] of [
      [relation.a, relation.b],
      [relation.b, relation.a],
    ] as const) {
      if (!ownIds.has(here.featureId) || allIds.has(there.featureId)) continue;
      const entry = outsideOf.get(there.featureId);
      const kind = strongestKind(relation);
      if (!entry) outsideOf.set(there.featureId, { with: new Set([here.featureId]), kind });
      else {
        entry.with.add(here.featureId);
        entry.kind = stronger(entry.kind, kind);
      }
    }
  }
  const outside = map.features.flatMap((feature): OutsideFeature[] => {
    const entry = outsideOf.get(feature.featureId);
    if (!entry) return [];
    return [
      {
        feature,
        domain: domainOf(feature),
        with: own.filter((inside) => entry.with.has(inside.featureId)),
        kind: entry.kind,
      },
    ];
  });

  return {
    key,
    name,
    ancestors,
    root,
    features: own.map((feature) => ({
      feature,
      chart: chartMarkOf(feature, states),
      pages: livePages(feature, states),
      repair: linkRepairOf(feature, states),
      related: counts.get(feature.featureId) ?? 0,
    })),
    children: (node?.children ?? []).map((child) => {
      const group = { key: child.domain.domainId, name: child.domain.name, features: featuresIn(map, child) };
      return summarize(group, relations, counts, [], states);
    }),
    count: all.length,
    withStateChart: withStateChart(all, states),
    relationsInside: pairsInside(allIds, relations),
    relatedOf,
    outside,
    ties: tiesAmong(map, ownIds, domainOf, states),
    alone: own.filter((feature) => !counts.has(feature.featureId)).map((feature) => feature.featureId),
    neighbours: neighboursOf(ownIds, root, groups, relations),
  };
}

/** What two or more of `inside` share, merged where the same Features share it. */
function tiesAmong(
  map: FeatureMap,
  inside: ReadonlySet<string>,
  domainOf: (feature: Feature) => FeatureDomain | null,
  states: LinkStates,
): FeatureTie[] {
  const order = new Map(map.features.map((feature, index) => [feature.featureId, index]));
  const ties = new Map<string, FeatureTie>();
  for (const { reason, features } of sharedThings(map, states)) {
    const featureIds = features.filter((feature) => inside.has(feature.featureId)).map((f) => f.featureId);
    if (featureIds.length < 2) continue;
    // The whole set of Features that share it: one Feature more or less elsewhere is another tie.
    const key = features.map((feature) => feature.featureId).join(" ");
    const tie = ties.get(key);
    if (tie) tie.reasons.push(reason);
    else {
      ties.set(key, {
        kind: reason.kind,
        reasons: [reason],
        featureIds,
        others: features
          .filter((feature) => !inside.has(feature.featureId))
          .map((feature) => ({ feature, domain: domainOf(feature) })),
      });
    }
  }
  return [...ties.values()]
    .map((tie) => {
      // Stable: within one kind the things keep the order the map names them in.
      const reasons = [...tie.reasons].sort((x, y) => rank(x.kind) - rank(y.kind));
      return { ...tie, reasons, kind: reasons[0]!.kind };
    })
    .sort(
      (x, y) =>
        rank(x.kind) - rank(y.kind) ||
        y.featureIds.length - x.featureIds.length ||
        order.get(x.featureIds[0]!)! - order.get(y.featureIds[0]!)!,
    );
}
