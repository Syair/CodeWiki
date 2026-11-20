/**
 * A Feature map as a reader walks it: Feature domains as a tree, each with
 * its Features, and the reverse links from a Page or a State chart back to
 * the Features that name it.
 *
 * Everything here is derived from one valid {@link FeatureMap} on every ask
 * and stored nowhere. The file stays flat and stays the only authority: a
 * second copy of the tree, or of the reverse links, would be a second place
 * for a regroup or a re-link to be forgotten.
 *
 * Free of Node imports, so a client component can import the types.
 */

import { pageIdKey } from "@/lib/wiki/page/page-url";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { FeatureDomainId, FeatureId } from "./id";
import type { Feature, FeatureDomain, FeatureMap, RetiredFeature } from "./schema";

/** One Feature domain with what sits directly inside it, in the file's order. */
export type FeatureDomainNode = {
  domain: FeatureDomain;
  features: Feature[];
  children: FeatureDomainNode[];
};

export type FeatureMapOutline = {
  /** The top-level Feature domains, in the file's order. */
  roots: FeatureDomainNode[];
  /** Features no Feature domain groups. They are Features all the same. */
  ungrouped: Feature[];
};

/**
 * The tree the flat file describes. The schema has already refused a
 * dangling parent and a containment cycle, so every Feature domain is
 * reached exactly once.
 */
export function outlineFeatureMap(map: FeatureMap): FeatureMapOutline {
  const nodes = new Map<FeatureDomainId, FeatureDomainNode>(
    map.featureDomains.map((domain) => [domain.domainId, { domain, features: [], children: [] }]),
  );
  const roots: FeatureDomainNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.domain.parentDomainId;
    (parent === null ? roots : nodes.get(parent)?.children)?.push(node);
  }
  const ungrouped: Feature[] = [];
  for (const feature of map.features) {
    (feature.domainId === null ? ungrouped : nodes.get(feature.domainId)?.features)?.push(feature);
  }
  return { roots, ungrouped };
}

/** How many Features sit in a Feature domain, at any depth. */
export function countFeatures(node: FeatureDomainNode): number {
  return node.children.reduce((sum, child) => sum + countFeatures(child), node.features.length);
}

/** The Feature a Feature id names in this map, or null: an id is never matched by name. */
export function findFeature(map: FeatureMap, featureId: FeatureId): Feature | null {
  return map.features.find((feature) => feature.featureId === featureId) ?? null;
}

/**
 * What became of a Feature id the map no longer holds as a Feature: the
 * retired entry and the Features that took its place, followed through any
 * that were retired in their turn. Null for an id the map never held.
 */
export function findRetiredFeature(
  map: FeatureMap,
  featureId: FeatureId,
): { retired: RetiredFeature; successors: Feature[] } | null {
  const retired = map.retiredFeatures.find((entry) => entry.featureId === featureId);
  if (!retired) return null;
  const successors: Feature[] = [];
  const seen = new Set<string>([retired.featureId]);
  const follow = (ids: readonly FeatureId[]) => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const live = findFeature(map, id);
      if (live) successors.push(live);
      else follow(map.retiredFeatures.find((entry) => entry.featureId === id)?.successors ?? []);
    }
  };
  follow(retired.successors);
  return { retired, successors };
}

/**
 * The Feature domains a Feature sits inside, outermost first; empty for a
 * Feature no Feature domain groups. A reader who arrives at a Feature must
 * find it on the map, and these are what has to be open for that.
 */
export function domainPath(map: FeatureMap, feature: Feature): FeatureDomain[] {
  const byId = new Map(map.featureDomains.map((domain) => [domain.domainId, domain]));
  const path: FeatureDomain[] = [];
  for (let at = feature.domainId; at !== null; ) {
    const domain = byId.get(at);
    if (!domain) break;
    path.unshift(domain);
    at = domain.parentDomainId;
  }
  return path;
}

/** How a Feature reaches a Page: it links the Page, or a State chart the Page owns. */
export type FeatureLinkToPage = {
  feature: Feature;
  /** The Feature lists the Page among its Pages. */
  linksPage: boolean;
  /** The ids of the Page's State charts the Feature links, in the Feature's order. */
  chartIds: string[];
};

/**
 * Every Feature that links `pageId` or a State chart it owns, in the map's
 * order. One Page can explain many Features, and all of them are returned:
 * none is "the" parent of the Page.
 */
export function featuresLinkingPage(map: FeatureMap, pageId: PageId | string): FeatureLinkToPage[] {
  const key = pageIdKey(pageId);
  return map.features.flatMap((feature) => {
    const linksPage = feature.pages.some(
      (link) => link.state === "linked" && pageIdKey(link.pageId) === key,
    );
    const chartIds = chartLinksOf(feature)
      .filter((link) => pageIdKey(link.ownerPageId) === key)
      .map((link) => link.chartId);
    return linksPage || chartIds.length > 0 ? [{ feature, linksPage, chartIds }] : [];
  });
}

/** Every Feature that links the State chart `chartId` of the Page `ownerPageId`, in the map's order. */
export function featuresLinkingChart(
  map: FeatureMap,
  ownerPageId: PageId | string,
  chartId: string,
): Feature[] {
  const key = pageIdKey(ownerPageId);
  return map.features.filter((feature) =>
    chartLinksOf(feature).some(
      (link) => pageIdKey(link.ownerPageId) === key && link.chartId === chartId,
    ),
  );
}

/** A State chart as the Feature map names one: its owner Page and its chart id. */
export type ChartRef = { ownerPageId: PageId; chartId: string };

/** The linked State charts of a Feature; none unless a chart is applicable to it. */
export function chartLinksOf(feature: Feature): ChartRef[] {
  if (feature.stateCharts.applicability !== "applicable") return [];
  return feature.stateCharts.links.flatMap((link) =>
    link.state === "linked" ? [{ ownerPageId: link.ownerPageId, chartId: link.chartId }] : [],
  );
}

/**
 * Every State chart the map links, once each, in the order the map first
 * names it. Two Features that link one chart name one chart: its identity is
 * the owner Page id and the chart id, never a Feature.
 */
export function linkedCharts(map: FeatureMap): ChartRef[] {
  const seen = new Set<string>();
  const charts: ChartRef[] = [];
  for (const feature of map.features) {
    for (const chart of chartLinksOf(feature)) {
      const key = `${pageIdKey(chart.ownerPageId)} ${chart.chartId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      charts.push(chart);
    }
  }
  return charts;
}
