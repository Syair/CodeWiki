/**
 * How the Features of one Feature map relate, read off what the map already
 * holds: two Features that link one State chart, where one hands over to the
 * other, that link one Page, or that cite one source file as Map evidence.
 *
 * A hand-over is the one kind a person approved as a relation: the other
 * three are read off links each Feature holds for its own sake. It has a
 * direction, which its reason keeps; as a pair it relates the two Features
 * like any other kind. A hand-over to another project's Feature relates
 * nothing here: this map holds only one end of it.
 *
 * Derived on every ask and stored nowhere, as the outline is. A relation is a
 * fact about two entries of the file and never a judgement: nothing here
 * reads a Feature's words, so a rename cannot make or break one, and no
 * relation exists that the file does not spell out twice. A shared Page or
 * State chart relates two Features only while the link leads somewhere: a
 * Page gone from the wiki, or a chart its owner no longer holds, is nothing
 * the two still share ({@link LinkStates}).
 *
 * Free of Node imports, so a client component can import the types.
 */

import { pageIdKey } from "@/lib/wiki/page/page-url";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { FeatureId } from "./id";
import { ALL_LINKS_LIVE, type LinkStates } from "./link-states";
import { chartLinksOf } from "./outline";
import type { Feature, FeatureMap } from "./schema";

/** What two Features have in common. One reason names one shared thing. */
export type FeatureRelationReason =
  | { kind: "state-chart"; ownerPageId: PageId; chartId: string }
  /** `from` hands over to `to`: the user who finishes `from` goes on with `to`. */
  | { kind: "hand-over"; from: HandOverEnd; to: HandOverEnd }
  | { kind: "page"; pageId: PageId }
  | { kind: "source-file"; path: string };

/** One end of a hand-over, named as the map names that Feature now. */
export type HandOverEnd = { featureId: FeatureId; name: string };

export type FeatureRelationKind = FeatureRelationReason["kind"];

/**
 * The kinds, strongest first. A shared State chart says the two Features are
 * steps of one task, a hand-over that the user goes from one to the other,
 * a shared Page that one text explains both, a shared source file only that
 * the same code backs both.
 */
export const RELATION_KINDS = [
  "state-chart",
  "hand-over",
  "page",
  "source-file",
] as const satisfies readonly FeatureRelationKind[];

/** Two Features that relate, `a` before `b` in the map's order. */
export type FeatureRelation = {
  a: Feature;
  b: Feature;
  /** Every reason, strongest kind first; never empty. */
  reasons: FeatureRelationReason[];
};

/** The kind a relation is shown as: its strongest reason's. */
export function strongestKind(relation: Pick<FeatureRelation, "reasons">): FeatureRelationKind {
  return relation.reasons[0]!.kind;
}

/** One State chart, Page or source file, with every Feature that names it. */
export type SharedThing = {
  reason: FeatureRelationReason;
  /** In the map's order, each once; a thing only one Feature names has one. */
  features: Feature[];
};

/**
 * Every State chart, Page and source file the map's Features name, once
 * each, in the order the map first names it, and every hand-over between two
 * of them. A thing two or more Features name is what relates them; the pairs
 * of {@link relateFeatures} are read off this list.
 */
export function sharedThings(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): SharedThing[] {
  return thingsByIndex(map, states).map(({ reason, features }) => ({
    reason,
    features: features.map((index) => map.features[index]!),
  }));
}

/** {@link sharedThings}, with the Features as indices into the map. */
function thingsByIndex(map: FeatureMap, states: LinkStates): { reason: FeatureRelationReason; features: number[] }[] {
  const shared = new Map<string, { reason: FeatureRelationReason; features: number[] }>();
  const name = (key: string, reason: FeatureRelationReason, feature: number) => {
    const entry = shared.get(key);
    if (!entry) shared.set(key, { reason, features: [feature] });
    // A Feature may cite one file through several symbols: it names the file once.
    else if (entry.features.at(-1) !== feature) entry.features.push(feature);
  };

  map.features.forEach((feature, index) => {
    for (const { ownerPageId, chartId } of chartLinksOf(feature)) {
      if (states.chart(ownerPageId, chartId) !== "live") continue;
      name(`state-chart ${pageIdKey(ownerPageId)} ${chartId}`, { kind: "state-chart", ownerPageId, chartId }, index);
    }
    for (const link of feature.pages) {
      if (link.state !== "linked" || states.page(link.pageId) !== "live") continue;
      name(`page ${pageIdKey(link.pageId)}`, { kind: "page", pageId: link.pageId }, index);
    }
    for (const { reference } of feature.evidence) {
      name(`source-file ${reference.path}`, { kind: "source-file", path: reference.path }, index);
    }
  });
  // A hand-over is a thing of its own, named by the two Features it joins,
  // the one earlier in the map first.
  const at = new Map(map.features.map((feature, index) => [feature.featureId as string, index]));
  map.features.forEach((feature, index) => {
    for (const handOver of feature.handsOverTo) {
      if ("projectId" in handOver) continue;
      const other = at.get(handOver.featureId);
      if (other === undefined || other === index) continue;
      const to = map.features[other]!;
      shared.set(`hand-over ${feature.featureId} ${to.featureId}`, {
        reason: {
          kind: "hand-over",
          from: { featureId: feature.featureId, name: feature.name },
          to: { featureId: to.featureId, name: to.name },
        },
        features: index < other ? [index, other] : [other, index],
      });
    }
  });
  return [...shared.values()];
}

/**
 * Every pair of Features that relates, once each, in the map's order (by the
 * first Feature, then by the second). Two loads of one map return the same
 * list, which is what keeps the view of it still.
 */
export function relateFeatures(map: FeatureMap, states: LinkStates = ALL_LINKS_LIVE): FeatureRelation[] {
  const pairs = new Map<string, { a: number; b: number; reasons: FeatureRelationReason[] }>();
  for (const { reason, features } of thingsByIndex(map, states)) {
    for (let i = 0; i < features.length; i++) {
      for (let j = i + 1; j < features.length; j++) {
        const [a, b] = [features[i]!, features[j]!];
        const key = `${a} ${b}`;
        const pair = pairs.get(key);
        if (pair) pair.reasons.push(reason);
        else pairs.set(key, { a, b, reasons: [reason] });
      }
    }
  }

  const rank = (reason: FeatureRelationReason) => RELATION_KINDS.indexOf(reason.kind);
  return [...pairs.values()]
    .sort((x, y) => x.a - y.a || x.b - y.b)
    .map(({ a, b, reasons }) => ({
      a: map.features[a]!,
      b: map.features[b]!,
      // A stable sort: within one kind the reasons keep the map's order.
      reasons: [...reasons].sort((x, y) => rank(x) - rank(y)),
    }));
}

/** The Feature on the other end of a relation, with the reasons, as one Feature sees it. */
export type RelatedFeature = { feature: Feature; reasons: FeatureRelationReason[] };

/** The Features that relate to `feature`, in the map's order. */
export function relatedFeatures(
  relations: readonly FeatureRelation[],
  feature: Pick<Feature, "featureId">,
): RelatedFeature[] {
  const before: RelatedFeature[] = [];
  const after: RelatedFeature[] = [];
  for (const { a, b, reasons } of relations) {
    if (a.featureId === feature.featureId) after.push({ feature: b, reasons });
    else if (b.featureId === feature.featureId) before.push({ feature: a, reasons });
  }
  // `relations` is sorted by its first Feature, then its second: so are both halves.
  return [...before, ...after];
}
