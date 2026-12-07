/**
 * What a writer hands the Map integrator: the whole Feature map as it should
 * read after the write, without anything CodeWiki owns.
 *
 * A draft names an entry the map already holds by its id, and a new entry by
 * a key that means something only inside the draft. It has no field for a map
 * id, a hash, a snapshot or a capture time, and the schema is strict, so a
 * caller or an Agent that supplies one is refused, never ignored. The
 * integrator mints the ids and takes the captures.
 *
 * The draft is the whole map on purpose. An entry of the current map that the
 * draft leaves out must be listed as removed: a writer that forgot a Feature
 * is told so, and never deletes it by omission.
 *
 * Free of Node imports, so a review screen can build and edit one.
 */

import { z } from "zod";
import { ReferenceAnchorSchema, referenceAnchor } from "@/lib/wiki/page/schema";
import type { FeatureDomainId, FeatureId } from "@/lib/wiki/feature-map/id";
import {
  FeatureDomainIdSchema,
  FeatureIdSchema,
  FeatureMapTextSchema as text,
  FeaturePageLinkSchema,
  FeatureStateChartsSchema,
  ProjectIdSchema,
  type FeatureMap,
  type HandOver,
} from "@/lib/wiki/feature-map/schema";

/** A handle for a new entry: lowercase words joined by hyphens, unique in its draft. */
const key = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "is not a draft key: expected lowercase words joined by hyphens");

const DomainRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing"), domainId: FeatureDomainIdSchema }),
  z.strictObject({ kind: z.literal("new"), key }),
]);

const FeatureRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing"), featureId: FeatureIdSchema }),
  z.strictObject({ kind: z.literal("new"), key }),
]);

/**
 * A hand-over as a draft names it: a Feature of this draft by its ref (an id
 * the map holds, or a new entry's key), or a Feature of another project by
 * that project's Project id and its Feature id.
 */
const DraftHandOverSchema = z.union([
  z.strictObject({ feature: FeatureRefSchema }),
  z.strictObject({
    projectId: ProjectIdSchema,
    featureId: FeatureIdSchema,
    /** A generated Hand-over's transition Reference, shown in review. */
    transition: ReferenceAnchorSchema.optional(),
  }),
]);

const DraftDomainSchema = z.strictObject({
  ref: DomainRefSchema,
  name: text,
  /** The Feature domain this one sits inside; null at the top. */
  parent: DomainRefSchema.nullable(),
});

const DraftFeatureSchema = z.strictObject({
  ref: FeatureRefSchema,
  name: text,
  userGoal: text,
  actor: text,
  expectedOutcome: text,
  boundary: text,
  nonGoals: z.array(text),
  domain: DomainRefSchema.nullable(),
  /** The References the Feature cites. Anchors only: the integrator captures. */
  evidence: z.array(ReferenceAnchorSchema).min(1),
  pages: z.array(FeaturePageLinkSchema),
  stateCharts: FeatureStateChartsSchema,
  /** The Features this one's boundary hands over to; none when left out. */
  handsOverTo: z.array(DraftHandOverSchema).default([]),
  /**
   * The writer examined this Feature's evidence for this write, so every
   * Reference is captured again. False carries the capture each Reference
   * already holds, and captures only the References the Feature gains.
   */
  verify: z.boolean(),
  /**
   * The removed Features this one takes the place of: one for each part of a
   * split, several for a merge. Each must be listed in `removedFeatures`.
   */
  replaces: z.array(FeatureIdSchema),
});

export const FeatureMapDraftSchema = z.strictObject({
  appScope: text,
  checkedScope: z.array(text),
  unknowns: z.array(text),
  featureDomains: z.array(DraftDomainSchema),
  features: z.array(DraftFeatureSchema),
  /** Every Feature of the current map that the draft does not keep. */
  removedFeatures: z.array(FeatureIdSchema),
  /** Every Feature domain of the current map that the draft does not keep. */
  removedFeatureDomains: z.array(FeatureDomainIdSchema),
});

export type FeatureMapDraft = z.infer<typeof FeatureMapDraftSchema>;
export type DraftFeature = z.infer<typeof DraftFeatureSchema>;
export type DraftDomain = z.infer<typeof DraftDomainSchema>;
export type DraftDomainRef = z.infer<typeof DomainRefSchema>;
export type DraftFeatureRef = z.infer<typeof FeatureRefSchema>;
export type DraftHandOver = z.infer<typeof DraftHandOverSchema>;

/** A stored hand-over as a draft names it. */
export function draftHandOver(entry: HandOver): DraftHandOver {
  return "projectId" in entry
    ? { projectId: entry.projectId, featureId: entry.featureId }
    : { feature: existingFeature(entry.featureId) };
}

export function existingDomain(domainId: FeatureDomainId): DraftDomainRef {
  return { kind: "existing", domainId };
}

export function existingFeature(featureId: FeatureId): DraftFeatureRef {
  return { kind: "existing", featureId };
}

/**
 * The draft that writes `map` back as it is: every entry named by its id,
 * nothing verified, nothing removed. The starting point for a change to an
 * existing map, such as binding one link or dropping one Feature.
 */
export function draftOfMap(map: FeatureMap): FeatureMapDraft {
  return {
    appScope: map.appScope,
    checkedScope: [...map.checkedScope],
    unknowns: [...map.unknowns],
    featureDomains: map.featureDomains.map((domain) => ({
      ref: existingDomain(domain.domainId),
      name: domain.name,
      parent: domain.parentDomainId === null ? null : existingDomain(domain.parentDomainId),
    })),
    features: map.features.map((feature) => ({
      ref: existingFeature(feature.featureId),
      name: feature.name,
      userGoal: feature.userGoal,
      actor: feature.actor,
      expectedOutcome: feature.expectedOutcome,
      boundary: feature.boundary,
      nonGoals: [...feature.nonGoals],
      domain: feature.domainId === null ? null : existingDomain(feature.domainId),
      evidence: feature.evidence.map((entry) => referenceAnchor(entry.reference)),
      pages: feature.pages.map((link) => ({ ...link })),
      stateCharts:
        feature.stateCharts.applicability === "applicable"
          ? { ...feature.stateCharts, links: feature.stateCharts.links.map((link) => ({ ...link })) }
          : { ...feature.stateCharts },
      handsOverTo: feature.handsOverTo.map(draftHandOver),
      verify: false,
      replaces: [],
    })),
    removedFeatures: [],
    removedFeatureDomains: [],
  };
}

/** An empty draft, for a wiki that holds no Feature map yet. */
export function emptyDraft(appScope: string): FeatureMapDraft {
  return {
    appScope,
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [],
    removedFeatures: [],
    removedFeatureDomains: [],
  };
}
