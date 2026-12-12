/**
 * The Feature map's file format (`feature-map.json`), and the one definition of
 * what a valid map is.
 *
 * The file is flat: Feature domains and Features are two lists that name each
 * other by id. Containment is a `parentDomainId`, and membership a `domainId`,
 * so regrouping a Feature or re-nesting a Feature domain rewrites one field
 * and moves nothing, which is what keeps an id stable across a regroup and a
 * review diff readable. Nesting the lists would rule out a dangling parent or
 * a containment cycle by construction, but a regroup would then cut and paste
 * a subtree, and a Feature in no Feature domain would need a list of its own.
 * The flat file can therefore say things a map cannot mean, and
 * {@link FeatureMapSchema} refuses each of them by name.
 *
 * Objects are strict. The map is authored truth and not a cache, so a key this
 * version does not know is a mistake to report: dropping it on read would let
 * the next write erase what someone wrote.
 */

import { z } from "zod";
import { invalidReviewIndex, UnknownReviewSchema } from "./unknowns";
import {
  hasMintedIdFormat,
  hasStateChartIdFormat,
  type MintedId,
  type PageId,
} from "@/lib/wiki/page/id-format";
import { ReferenceAnchorSchema, referenceUnitKey } from "@/lib/wiki/page/schema";
import type { FeatureDomainId, FeatureId, FeatureMapId } from "./id";

/**
 * The `schemaVersion` this build writes. Version 2 records when a piece of
 * Map evidence was captured, lets an entry that is not captured say why, and
 * keeps the id of a Feature that was split, merged or removed. Version 3 lets
 * a Feature name the Features its boundary hands over to (COD-248).
 * Version 4 keeps the reviewer’s reasons for closing and merging Unknowns.
 * An older file is still read (`migrate.ts`), and is rewritten only by an
 * explicit write.
 */
export const FEATURE_MAP_SCHEMA_VERSION = 4;

function mintedId<Id extends MintedId<string>>(name: string) {
  // The brand changes only the TypeScript type, so the wire schema is a string in both directions.
  return z.string().refine((value): value is Id => hasMintedIdFormat(value), {
    error: ({ input }) => `${JSON.stringify(input)} is not ${name}: expected the 26-character id CodeWiki mints`,
  });
}

const mapId = mintedId<FeatureMapId>("a Feature map id");
const domainId = mintedId<FeatureDomainId>("a Feature domain id");
const featureId = mintedId<FeatureId>("a Feature id");
const pageId = mintedId<PageId>("a Page id");
// The type `ProjectId` of placement/policy.ts, which sits above this layer:
// spelled out here, it is the same type.
const projectId = mintedId<MintedId<"project">>("a Project id");

/** The id shapes a Map integrator draft names an existing entry by. */
export const FeatureDomainIdSchema = domainId;
export const FeatureIdSchema = featureId;
export const ProjectIdSchema = projectId;

const text = z.string().regex(/\S/, "must not be blank");
/** A text field of the map: any string that is not blank. */
export const FeatureMapTextSchema = text;

// The format a State chart's own model requires of its id, so a link can
// only name a chart that could exist.
const chartId = z
  .string()
  .refine(hasStateChartIdFormat, "is not a chart id: expected lowercase words joined by hyphens");

/**
 * The source snapshot a piece of Map evidence was verified against: the commit,
 * and whether the working tree matched it. A hash taken over uncommitted work
 * is not the content of `commit`, and a verdict has to know which it holds.
 *
 * `commit` is not format-checked, for the reason a Page's `generated_at_sha`
 * is not: a junk stamp should cost one Reference its verdict, and a schema
 * failure here would cost the reader the whole map.
 */
const SourceSnapshotSchema = z.strictObject({
  commit: z.string().min(1),
  /**
   * Whether the cited file was committed and unchanged at `commit` when the
   * hash was taken. It speaks for that one file: a change elsewhere in the
   * working tree is no part of what this Reference hashed.
   */
  clean: z.boolean(),
});

/**
 * Whether CodeWiki has captured this evidence. A hash never exists without the
 * snapshot it was taken from, and an entry nobody has verified says so instead
 * of carrying a placeholder hash that a verdict could read as Fresh. Such an
 * entry may say why it holds no capture; it still claims nothing about the
 * code.
 */
export const MapEvidenceCaptureSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("uncaptured"), reason: text.optional() }),
  z.strictObject({
    state: z.literal("captured"),
    contentHash: z.string().min(1),
    snapshot: SourceSnapshotSchema,
    /** When the hash was taken, as an ISO 8601 instant. */
    capturedAt: z.iso.datetime(),
  }),
]);

/**
 * One Reference a Feature cites directly. The Reference is an anchor only: its
 * `path` identifies the source file under the WikiTarget's source root, and
 * its citation unit is the canonical locator. The evidence sits beside it, in
 * `capture`, because the map owns that evidence and a Page's hash fields would
 * let a caller supply one.
 */
const MapEvidenceSchema = z.strictObject({
  reference: ReferenceAnchorSchema,
  capture: MapEvidenceCaptureSchema,
});

/** A link target that does not exist yet is `pending`, never an invented id. */
const pendingLink = z.strictObject({ state: z.literal("pending"), description: text });

export const FeaturePageLinkSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("linked"), pageId }),
  pendingLink,
]);

export const StateChartLinkSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("linked"), ownerPageId: pageId, chartId }),
  pendingLink,
]);

/**
 * Whether a State chart suits this Feature, and the charts when one does. The
 * links live inside the `applicable` case so that a Feature judged unsuited,
 * or not judged yet, cannot also point at a chart. None of the three cases
 * says anything about whether the Feature exists.
 */
export const FeatureStateChartsSchema = z.discriminatedUnion("applicability", [
  z.strictObject({
    applicability: z.literal("applicable"),
    reason: text,
    links: z.array(StateChartLinkSchema),
  }),
  z.strictObject({ applicability: z.literal("not-applicable"), reason: text }),
  z.strictObject({ applicability: z.literal("undetermined"), reason: text }),
]);

/**
 * Where a Feature's boundary hands over: the Feature that takes over where
 * this one stops. A Feature of this map is named by its id alone; a Feature
 * of another project, a member of the same **Workspace**, by that project's
 * Project id and its Feature id, both stable. The relation has a direction
 * and is stored on the Feature that hands over only: the other end reads it
 * as "reached from", derived and stored nowhere.
 *
 * `unverified` marks a hand-over to another project that was written without
 * looking at that project's map: by the Live endpoint or the CLI, which never
 * read the registry, or by the app when the project is not registered here.
 * The app clears it on a later write that finds the target Feature held.
 */
export const HandOverSchema = z.union([
  z.strictObject({ featureId }),
  z.strictObject({ projectId, featureId, unverified: z.literal(true).optional() }),
]);

const FeatureDomainSchema = z.strictObject({
  domainId,
  name: text,
  /** The Feature domain this one sits inside; null at the top. */
  parentDomainId: domainId.nullable(),
});

const FeatureSchema = z.strictObject({
  featureId,
  name: text,
  userGoal: text,
  actor: text,
  expectedOutcome: text,
  boundary: text,
  nonGoals: z.array(text),
  /** Null for a Feature no Feature domain groups yet. */
  domainId: domainId.nullable(),
  // A Feature is asserted only on Map evidence, so one with none is a
  // candidate and has no place in the map.
  evidence: z.array(MapEvidenceSchema).min(1),
  pages: z.array(FeaturePageLinkSchema),
  stateCharts: FeatureStateChartsSchema,
  /** Omitted from the file when empty, so a Feature that hands over to nothing reads as it did. */
  handsOverTo: z.array(HandOverSchema).default([]),
});

/**
 * What is left of a Feature that a split, a merge or a removal took out of the
 * map: its id, the name it had, and the Features that took its place, none for
 * a removal. It keeps an old link honest, which then says where the Feature
 * went, and it keeps the id from ever naming something else.
 */
const RetiredFeatureSchema = z.strictObject({
  featureId,
  name: text,
  successors: z.array(featureId),
});

const FeatureMapFileSchema = z.strictObject({
  schemaVersion: z.literal(FEATURE_MAP_SCHEMA_VERSION),
  mapId,
  /** What the documented app is, as far as this map describes it. */
  appScope: text,
  /** What was examined to assert the Features. Outside it, absence means nothing. */
  checkedScope: z.array(text),
  /** What the map knowingly leaves unanswered. */
  unknowns: z.array(text),
  unknownReviews: z.array(UnknownReviewSchema).optional(),
  featureDomains: z.array(FeatureDomainSchema),
  features: z.array(FeatureSchema),
  retiredFeatures: z.array(RetiredFeatureSchema),
});

type Issue = { path: (string | number)[]; message: string };

/** What the flat file can say that a Feature map cannot mean. */
function integrityIssues(map: z.infer<typeof FeatureMapFileSchema>): Issue[] {
  const issues: Issue[] = [];
  const report = (path: Issue["path"], message: string) => void issues.push({ path, message });
  if (map.unknownReviews) {
    const index = invalidReviewIndex(map.unknowns, map.unknownReviews);
    if (index !== null) report(["unknownReviews", index], "A closed question must occur once and its merge target must have been open.");
  }

  // Everything minted here shares one namespace, so an id names one thing.
  const owners = new Map<string, string>([[map.mapId, "the Feature map"]]);
  const claim = (id: string, owner: string, path: Issue["path"]) => {
    const taken = owners.get(id);
    if (taken === undefined) owners.set(id, owner);
    else report(path, `${id} is already the id of ${taken}`);
  };
  const parentOf = new Map<FeatureDomainId, FeatureDomainId | null>();
  map.featureDomains.forEach((domain, i) => {
    claim(domain.domainId, `Feature domain ${JSON.stringify(domain.name)}`, ["featureDomains", i, "domainId"]);
    if (!parentOf.has(domain.domainId)) parentOf.set(domain.domainId, domain.parentDomainId);
  });
  map.features.forEach((feature, i) =>
    claim(feature.featureId, `Feature ${JSON.stringify(feature.name)}`, ["features", i, "featureId"]),
  );

  map.retiredFeatures.forEach((retired, i) =>
    claim(retired.featureId, `the retired Feature ${JSON.stringify(retired.name)}`, [
      "retiredFeatures",
      i,
      "featureId",
    ]),
  );
  // A successor is a Feature of the map, or one retired in its turn: a chain
  // of splits stays readable from its first id.
  const featureIds = new Set<string>([
    ...map.features.map((feature) => feature.featureId),
    ...map.retiredFeatures.map((retired) => retired.featureId),
  ]);
  map.retiredFeatures.forEach((retired, i) => {
    retired.successors.forEach((successor, j) => {
      const path = ["retiredFeatures", i, "successors", j];
      if (successor === retired.featureId) {
        report(path, `the retired Feature ${retired.featureId} names itself as its successor`);
      } else if (!featureIds.has(successor)) {
        report(path, `the retired Feature ${retired.featureId} names ${successor}, which is not a Feature of this map`);
      }
    });
  });

  map.featureDomains.forEach(({ domainId: id, parentDomainId: parent }, i) => {
    if (parent !== null && !parentOf.has(parent)) {
      report(
        ["featureDomains", i, "parentDomainId"],
        `Feature domain ${id} sits inside ${parent}, which is not a Feature domain of this map`,
      );
    }
  });

  const settled = new Set<FeatureDomainId>();
  for (const { domainId: start } of map.featureDomains) {
    const chain: FeatureDomainId[] = [];
    let at: FeatureDomainId | null | undefined = start;
    while (at != null && !settled.has(at) && !chain.includes(at)) {
      chain.push(at);
      at = parentOf.get(at);
    }
    if (at != null && !settled.has(at)) {
      const closing = at;
      report(
        ["featureDomains", map.featureDomains.findIndex((domain) => domain.domainId === closing), "parentDomainId"],
        `Feature domains contain each other: ${[...chain.slice(chain.indexOf(closing)), closing].join(" inside ")}`,
      );
    }
    for (const id of chain) settled.add(id);
  }

  // A Feature domain never borrows a Page's identity, and neither does a
  // Feature. Only a reuse the file itself shows can be caught here.
  const namesPage = (id: PageId, path: Issue["path"]) => {
    const taken = owners.get(id);
    if (taken !== undefined) report(path, `${id} is the id of ${taken} and cannot also name a Page`);
  };

  // A hand-over inside the map names a Feature it holds; a retired one is no target.
  const liveFeatures = new Set<string>(map.features.map((feature) => feature.featureId));
  map.features.forEach((feature, i) => {
    const at = ["features", i];
    if (feature.domainId !== null && !parentOf.has(feature.domainId)) {
      report(
        [...at, "domainId"],
        `Feature ${feature.featureId} belongs to ${feature.domainId}, which is not a Feature domain of this map`,
      );
    }

    const seen = new Set<string>();
    const once = (key: string, path: Issue["path"], what: string) => {
      if (seen.has(key)) report(path, `Feature ${feature.featureId} ${what} more than once`);
      seen.add(key);
    };
    feature.evidence.forEach(({ reference }, j) => {
      const unit = referenceUnitKey(reference);
      once(`evidence ${reference.kind} ${unit}`, [...at, "evidence", j, "reference"], `cites ${unit}`);
    });
    feature.pages.forEach((link, j) => {
      if (link.state !== "linked") return;
      const path = [...at, "pages", j, "pageId"];
      namesPage(link.pageId, path);
      once(`page ${link.pageId}`, path, `links Page ${link.pageId}`);
    });
    feature.handsOverTo.forEach((handOver, j) => {
      const path = [...at, "handsOverTo", j];
      if ("projectId" in handOver) {
        once(`hand-over ${handOver.projectId} ${handOver.featureId}`, path, `hands over to ${handOver.featureId} of ${handOver.projectId}`);
        return;
      }
      once(`hand-over ${handOver.featureId}`, path, `hands over to ${handOver.featureId}`);
      if (handOver.featureId === feature.featureId) {
        report([...path, "featureId"], `Feature ${feature.featureId} hands over to itself`);
      } else if (!liveFeatures.has(handOver.featureId)) {
        report(
          [...path, "featureId"],
          `Feature ${feature.featureId} hands over to ${handOver.featureId}, which is not a Feature of this map`,
        );
      }
    });
    if (feature.stateCharts.applicability !== "applicable") return;
    feature.stateCharts.links.forEach((link, j) => {
      if (link.state !== "linked") return;
      const path = [...at, "stateCharts", "links", j];
      namesPage(link.ownerPageId, [...path, "ownerPageId"]);
      once(
        `chart ${link.ownerPageId} ${link.chartId}`,
        path,
        `links State chart ${JSON.stringify(link.chartId)} of Page ${link.ownerPageId}`,
      );
    });
  });

  return issues;
}

export const FeatureMapSchema = FeatureMapFileSchema.superRefine((map, ctx) => {
  for (const issue of integrityIssues(map)) ctx.addIssue({ code: "custom", ...issue });
});

export type FeatureMap = z.infer<typeof FeatureMapSchema>;
export type Feature = z.infer<typeof FeatureSchema>;
export type FeatureDomain = z.infer<typeof FeatureDomainSchema>;
export type RetiredFeature = z.infer<typeof RetiredFeatureSchema>;
export type MapEvidence = z.infer<typeof MapEvidenceSchema>;
export type MapEvidenceCapture = z.infer<typeof MapEvidenceCaptureSchema>;
export type SourceSnapshot = z.infer<typeof SourceSnapshotSchema>;
export type FeaturePageLink = z.infer<typeof FeaturePageLinkSchema>;
export type StateChartLink = z.infer<typeof StateChartLinkSchema>;
export type HandOver = z.infer<typeof HandOverSchema>;
export type FeatureStateCharts = z.infer<typeof FeatureStateChartsSchema>;
