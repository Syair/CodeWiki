/**
 * What a draft changes in the Feature map it is built on, for a person to
 * review before anything is written, and the draft that is left when the
 * reviewer declines single items.
 *
 * The diff is computed from the same draft the Map integrator is handed, so
 * what a reviewer is shown is what an approval writes. It names every entry
 * the draft adds, changes or removes. A removal is always an item of its
 * own: a Feature that is split, merged or replaced shows as removed, with
 * what takes its place, and never as a rename of something else. A rename is
 * a change of the name on one Feature id.
 *
 * Pure and free of Node imports, so the review screen can use it.
 */

import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { Feature, FeatureMap, FeaturePageLink, StateChartLink } from "@/lib/wiki/feature-map/schema";
import {
  draftHandOver,
  draftOfMap,
  type DraftDomainRef,
  type DraftFeature,
  type DraftHandOver,
  type FeatureMapDraft,
} from "./draft";

/** One field of an entry, before and after. */
export type FieldChange = { field: string; before: string; after: string };

/** What a list gained and lost. */
export type ListChange = { added: string[]; removed: string[] };

/**
 * How a removed Feature leaves the map: `split` into several Features,
 * `merged` with others into one, `replaced` by one Feature that takes only
 * its place, or `removed` with nothing in its place.
 */
export type RemovalKind = "removed" | "split" | "merged" | "replaced";

export type FeatureChange =
  | {
      kind: "added";
      /** The item id a reviewer declines it by ({@link withoutItems}). */
      item: string;
      name: string;
      userGoal: string;
      domain: string | null;
      evidence: string[];
      links: string[];
      stateChart: string;
      /** The names of the removed Features this one takes the place of. */
      replaces: string[];
    }
  | {
      kind: "changed";
      item: string;
      featureId: string;
      name: string;
      fields: FieldChange[];
      evidence: ListChange;
      /** Every Reference is captured by the write, whether or not it was captured before. */
      reverified: boolean;
      links: ListChange;
    }
  | {
      kind: "removed";
      item: string;
      featureId: string;
      name: string;
      how: RemovalKind;
      /** The names of the Features that take its place. */
      successors: string[];
    };

export type DomainChange =
  | { kind: "added"; name: string; parent: string | null }
  | { kind: "changed"; domainId: string; name: string; fields: FieldChange[] }
  | { kind: "removed"; domainId: string; name: string };

export type MapDiff = {
  features: FeatureChange[];
  featureDomains: DomainChange[];
  /** The app scope, when the draft rewrites it. */
  appScope: FieldChange | null;
  checkedScope: ListChange;
  unknowns: ListChange;
};

/** The item id of a Feature the draft adds, by its draft key. */
export const addedItem = (key: string): string => `new:${key}`;
/** The item id of a change to, or the removal of, a Feature the map holds. */
export const featureItem = (featureId: string): string => `feature:${featureId}`;

const NONE = "none";

function pageLinkText(link: FeaturePageLink): string {
  return link.state === "linked" ? `Page ${link.pageId}` : `Page to write: ${link.description}`;
}

function chartLinkText(link: StateChartLink): string {
  return link.state === "linked"
    ? `State chart ${link.chartId} of Page ${link.ownerPageId}`
    : `State chart to write: ${link.description}`;
}

/**
 * The name of another project's Feature, when the reviewer's context knows
 * it (a Workspace run shows the Agent each member's Features); null otherwise.
 */
export type ForeignFeatureNames = (projectId: string, featureId: string) => string | null;

const NO_FOREIGN_NAMES: ForeignFeatureNames = () => null;

/** A hand-over as a reviewer reads it, the target named as the draft or the context names it. */
type HandOverName = (entry: DraftHandOver) => string;

function linkTexts(
  feature: Pick<Feature, "pages" | "stateCharts"> & { handsOverTo: readonly DraftHandOver[] },
  handOverName: HandOverName,
): string[] {
  return [
    ...feature.pages.map(pageLinkText),
    ...(feature.stateCharts.applicability === "applicable" ? feature.stateCharts.links.map(chartLinkText) : []),
    ...feature.handsOverTo.map((entry) =>
      `Hands over to ${handOverName(entry)}` +
      ("transition" in entry && entry.transition ? ` (transition Reference ${referenceUnitKey(entry.transition)})` : ""),
    ),
  ];
}

function chartText(charts: Feature["stateCharts"]): string {
  return `${charts.applicability}. ${charts.reason}`;
}

function listChange(before: readonly string[], after: readonly string[]): ListChange {
  const had = new Set(before);
  const has = new Set(after);
  return { added: after.filter((entry) => !had.has(entry)), removed: before.filter((entry) => !has.has(entry)) };
}

const isEmpty = (change: ListChange): boolean => change.added.length === 0 && change.removed.length === 0;

function field(name: string, before: string, after: string): FieldChange[] {
  return before === after ? [] : [{ field: name, before, after }];
}

export function isEmptyDiff(diff: MapDiff): boolean {
  return (
    diff.features.length === 0 &&
    diff.featureDomains.length === 0 &&
    diff.appScope === null &&
    isEmpty(diff.checkedScope) &&
    isEmpty(diff.unknowns)
  );
}

/** What writing `draft` over `current` adds, changes and removes. `current` is null when there is no map. */
export function diffFeatureMap(
  current: FeatureMap | null,
  draft: FeatureMapDraft,
  foreignNames: ForeignFeatureNames = NO_FOREIGN_NAMES,
): MapDiff {
  const features = new Map(current?.features.map((feature) => [feature.featureId as string, feature]) ?? []);
  const domains = new Map(current?.featureDomains.map((domain) => [domain.domainId as string, domain]) ?? []);
  const newDomainName = new Map(
    draft.featureDomains.flatMap((domain) => (domain.ref.kind === "new" ? [[domain.ref.key, domain.name] as const] : [])),
  );
  const domainName = (ref: DraftDomainRef | null): string | null =>
    ref === null
      ? null
      : ref.kind === "new"
        ? (newDomainName.get(ref.key) ?? ref.key)
        : (draft.featureDomains.find((domain) => domain.ref.kind === "existing" && domain.ref.domainId === ref.domainId)
            ?.name ??
          domains.get(ref.domainId)?.name ??
          ref.domainId);
  const currentDomainName = (id: string | null): string | null => (id === null ? null : (domains.get(id)?.name ?? id));
  const nameOf = (featureId: string): string => features.get(featureId)?.name ?? featureId;
  const newFeatureName = new Map(
    draft.features.flatMap((entry) => (entry.ref.kind === "new" ? [[entry.ref.key, entry.name] as const] : [])),
  );
  const draftName = (featureId: string): string =>
    draft.features.find((entry) => entry.ref.kind === "existing" && entry.ref.featureId === featureId)?.name ??
    nameOf(featureId);
  const handOverName: HandOverName = (entry) => {
    if ("feature" in entry) {
      const { feature } = entry;
      return `“${feature.kind === "new" ? (newFeatureName.get(feature.key) ?? feature.key) : draftName(feature.featureId)}”`;
    }
    const name = foreignNames(entry.projectId, entry.featureId);
    return name ? `“${name}” in another project` : `Feature ${entry.featureId} of project ${entry.projectId}`;
  };

  const changes: FeatureChange[] = [];
  for (const entry of draft.features) {
    if (entry.ref.kind === "new") {
      changes.push({
        kind: "added",
        item: addedItem(entry.ref.key),
        name: entry.name,
        userGoal: entry.userGoal,
        domain: domainName(entry.domain),
        evidence: entry.evidence.map(referenceUnitKey),
        links: linkTexts(entry, handOverName),
        stateChart: chartText(entry.stateCharts),
        replaces: entry.replaces.map(nameOf),
      });
      continue;
    }
    const before = features.get(entry.ref.featureId);
    // An id the map does not hold is the integrator's refusal to make, not a change to show.
    if (!before) continue;
    const fields = [
      ...field("Name", before.name, entry.name),
      ...field("User goal", before.userGoal, entry.userGoal),
      ...field("Actor", before.actor, entry.actor),
      ...field("Expected outcome", before.expectedOutcome, entry.expectedOutcome),
      ...field("Boundary", before.boundary, entry.boundary),
      ...field("Non-goals", before.nonGoals.join("; ") || NONE, entry.nonGoals.join("; ") || NONE),
      ...field("Feature domain", currentDomainName(before.domainId) ?? NONE, domainName(entry.domain) ?? NONE),
      ...field("State chart", chartText(before.stateCharts), chartText(entry.stateCharts)),
    ];
    const evidence = listChange(
      before.evidence.map((held) => referenceUnitKey(held.reference as ReferenceAnchor)),
      entry.evidence.map(referenceUnitKey),
    );
    const links = listChange(
      linkTexts({ ...before, handsOverTo: before.handsOverTo.map(draftHandOver) }, handOverName),
      linkTexts(entry, handOverName),
    );
    if (fields.length === 0 && isEmpty(evidence) && isEmpty(links) && !entry.verify) continue;
    changes.push({
      kind: "changed",
      item: featureItem(entry.ref.featureId),
      featureId: entry.ref.featureId,
      name: entry.name,
      fields,
      evidence,
      reverified: entry.verify,
      links,
    });
  }

  for (const featureId of draft.removedFeatures) {
    const successors = draft.features.filter((entry) => entry.replaces.includes(featureId));
    const how: RemovalKind =
      successors.length === 0
        ? "removed"
        : successors.length > 1
          ? "split"
          : successors[0].replaces.length > 1
            ? "merged"
            : "replaced";
    changes.push({
      kind: "removed",
      item: featureItem(featureId),
      featureId,
      name: nameOf(featureId),
      how,
      successors: successors.map((entry) => entry.name),
    });
  }

  const domainChanges: DomainChange[] = [];
  for (const entry of draft.featureDomains) {
    if (entry.ref.kind === "new") {
      domainChanges.push({ kind: "added", name: entry.name, parent: domainName(entry.parent) });
      continue;
    }
    const before = domains.get(entry.ref.domainId);
    if (!before) continue;
    const fields = [
      ...field("Name", before.name, entry.name),
      ...field("Inside", currentDomainName(before.parentDomainId) ?? NONE, domainName(entry.parent) ?? NONE),
    ];
    if (fields.length > 0) domainChanges.push({ kind: "changed", domainId: entry.ref.domainId, name: entry.name, fields });
  }
  for (const domainId of draft.removedFeatureDomains) {
    domainChanges.push({ kind: "removed", domainId, name: domains.get(domainId)?.name ?? domainId });
  }

  return {
    features: changes,
    featureDomains: domainChanges,
    appScope:
      current !== null && current.appScope !== draft.appScope
        ? { field: "App scope", before: current.appScope, after: draft.appScope }
        : null,
    checkedScope: listChange(current?.checkedScope ?? [], draft.checkedScope),
    unknowns: listChange(current?.unknowns ?? [], draft.unknowns),
  };
}

/**
 * The draft with the items a reviewer declined taken out, so that an approval
 * writes exactly what is left of the diff.
 *
 * A declined addition is dropped. A declined change puts the Feature back as
 * the map holds it. A declined removal keeps the Feature, and no other
 * Feature then claims to replace it. A Feature domain the draft adds or
 * removes follows the Features: one that is left empty is not added, and one
 * a kept Feature still sits in is not removed.
 */
export function withoutItems(
  draft: FeatureMapDraft,
  current: FeatureMap | null,
  declined: ReadonlySet<string>,
): FeatureMapDraft {
  if (declined.size === 0) return draft;
  const asHeld = new Map<string, DraftFeature>();
  const heldDomains = current ? draftOfMap(current) : null;
  for (const entry of heldDomains?.features ?? []) {
    if (entry.ref.kind === "existing") asHeld.set(entry.ref.featureId, entry);
  }

  const kept = new Set(draft.removedFeatures.filter((featureId) => declined.has(featureItem(featureId))));
  const features = draft.features
    .filter((entry) => !(entry.ref.kind === "new" && declined.has(addedItem(entry.ref.key))))
    .map((entry) => {
      const restored =
        entry.ref.kind === "existing" && declined.has(featureItem(entry.ref.featureId))
          ? asHeld.get(entry.ref.featureId)
          : undefined;
      const next = restored ?? entry;
      return kept.size === 0 ? next : { ...next, replaces: next.replaces.filter((featureId) => !kept.has(featureId)) };
    });
  // A removal that is declined: the Feature goes back in, where the map has
  // it, so a draft with everything declined writes the file back unchanged.
  const position = new Map(current?.features.map((entry, index) => [entry.featureId as string, index]) ?? []);
  for (const featureId of kept) {
    const held = asHeld.get(featureId);
    if (!held) continue;
    const at = position.get(featureId) ?? Number.MAX_SAFE_INTEGER;
    const before = features.findIndex(
      (entry) =>
        entry.ref.kind === "new" || (position.get(entry.ref.featureId) ?? Number.MAX_SAFE_INTEGER) > at,
    );
    features.splice(before === -1 ? features.length : before, 0, held);
  }

  // Feature domains follow the Features that are left.
  const usedNew = new Set<string>();
  const usedExisting = new Set<string>();
  const parentOf = (ref: DraftDomainRef): DraftDomainRef | null => {
    const inDraft = draft.featureDomains.find((domain) =>
      domain.ref.kind === "new"
        ? ref.kind === "new" && domain.ref.key === ref.key
        : ref.kind === "existing" && domain.ref.domainId === ref.domainId,
    );
    if (inDraft) return inDraft.parent;
    if (ref.kind === "new") return null;
    const id = ref.domainId;
    return heldDomains?.featureDomains.find((domain) => domain.ref.kind === "existing" && domain.ref.domainId === id)
      ?.parent ?? null;
  };
  const keepDomain = (start: DraftDomainRef | null) => {
    let ref = start;
    while (ref !== null) {
      const seen = ref.kind === "new" ? usedNew : usedExisting;
      const key = ref.kind === "new" ? ref.key : ref.domainId;
      if (seen.has(key)) return;
      seen.add(key);
      ref = parentOf(ref);
    }
  };
  for (const entry of features) keepDomain(entry.domain);
  for (const domain of draft.featureDomains) {
    if (domain.ref.kind === "existing") keepDomain(domain.parent);
  }

  // A declined new Feature takes the hand-overs that name it along.
  const declinedKeys = new Set(
    draft.features.flatMap((entry) =>
      entry.ref.kind === "new" && declined.has(addedItem(entry.ref.key)) ? [entry.ref.key] : [],
    ),
  );
  const handingOver = (entry: DraftFeature): DraftFeature =>
    declinedKeys.size === 0
      ? entry
      : {
          ...entry,
          handsOverTo: entry.handsOverTo.filter(
            (handOver) => !("feature" in handOver && handOver.feature.kind === "new" && declinedKeys.has(handOver.feature.key)),
          ),
        };

  const restoredDomains = draft.removedFeatureDomains.filter((domainId) => usedExisting.has(domainId));
  return {
    ...draft,
    features: features.map(handingOver),
    featureDomains: [
      ...draft.featureDomains.filter((domain) => domain.ref.kind === "existing" || usedNew.has(domain.ref.key)),
      ...(heldDomains?.featureDomains.filter(
        (domain) => domain.ref.kind === "existing" && restoredDomains.includes(domain.ref.domainId),
      ) ?? []),
    ],
    removedFeatures: draft.removedFeatures.filter((featureId) => !kept.has(featureId)),
    removedFeatureDomains: draft.removedFeatureDomains.filter((domainId) => !usedExisting.has(domainId)),
  };
}
