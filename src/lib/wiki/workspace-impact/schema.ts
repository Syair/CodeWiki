import { z } from "zod";
import { FULL_SHA_PATTERN } from "@/lib/git-object-name";
import { ProjectIdSchema, FeatureIdSchema } from "@/lib/wiki/feature-map/schema";
import { CONNECTION_VERBS } from "@/lib/wiki/workspace/workspace-map-file";

export const WORKSPACE_IMPACT_VERSION = 1;
export const MAX_IMPACT_DIFF_BYTES = 256 * 1024;
export const MAX_IMPACT_TIME_MS = 30000;

// Starting points for V1. These are policy bounds, not measured capacity.
export const DEFAULT_IMPACT_LIMITS = Object.freeze({
  depth: 3, nodes: 128, edges: 256, paths: 256, changes: 64,
  scanFiles: 768, scanEntries: 12000, scanBytes: 12 * 1024 * 1024, timeMs: 15000,
  items: 30, summaryBytes: 48 * 1024, detailItems: 30, detailBytes: 24 * 1024,
});

const whole = (max: number, min = 0) => z.number().int().min(min).max(max);
const limits = z.strictObject({
  depth: whole(5), nodes: whole(256), edges: whole(1024), paths: whole(1024), changes: whole(256, 1),
  scanFiles: whole(2400), scanEntries: whole(40000), scanBytes: whole(32 * 1024 * 1024),
  timeMs: whole(MAX_IMPACT_TIME_MS, 1), items: whole(100), summaryBytes: whole(96 * 1024, 12288),
  detailItems: whole(100), detailBytes: whole(48 * 1024, 1024),
});

export type ImpactLimits = z.infer<typeof limits>;
const version = z.literal(WORKSPACE_IMPACT_VERSION);
const workspaceId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const memberId = z.string().regex(/^im_[0-9a-f]{64}$/);
const analysisId = z.string().regex(/^ia_[0-9a-f]{64}$/);
const itemId = z.string().regex(/^ii_[0-9a-f]{64}$/);
const evidenceId = z.string().regex(/^ie_[0-9a-f]{64}$/);
const sha = z.string().regex(FULL_SHA_PATTERN);
// Only local commit expressions. Git still receives them behind --end-of-options.
const ref = z.string().max(255).regex(/^[A-Za-z0-9][A-Za-z0-9./_~^+-]*$/);

export function isImpactPath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !/[\p{Cc}\\:<>"|?*\uFFFD]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && !/[. ]$/.test(part) &&
      !/^\.git$/i.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

const filePath = z.string().refine(isImpactPath, "Expected a canonical repository-relative path");
const symbol = z.string().min(1).max(256).regex(/^[^\p{Cc}]+$/u);
const selector = z.union([memberId, ProjectIdSchema]);
const source = z.enum(["worktree", "external"]);
const seed = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), path: filePath }),
  z.strictObject({ kind: z.literal("symbol"), path: filePath, symbol }),
  z.strictObject({ kind: z.literal("feature"), featureId: FeatureIdSchema }),
]);

const seedInput = z.strictObject({ kind: z.literal("seeds"), seeds: z.array(seed).min(1).max(256) });
/**
 * What a caller asks the summary to carry beyond the V1 response. Opt-in, so a
 * caller that sends none gets the V1 response byte for byte.
 */
export const IMPACT_SUMMARY_INCLUDES = ["checkoutTokens"] as const;
export const WorkspaceImpactLocalRequestSchema = z.strictObject({
  version, member: selector, limits: limits.partial().optional(),
  include: z.array(z.enum(IMPACT_SUMMARY_INCLUDES)).min(1).max(IMPACT_SUMMARY_INCLUDES.length).optional(),
  input: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("commits"), base: ref, head: ref }),
    z.strictObject({ kind: z.literal("diff"), base: ref, source, diff: z.string().max(MAX_IMPACT_DIFF_BYTES) }),
    seedInput,
  ]),
});
export const WorkspaceImpactRequestSchema = WorkspaceImpactLocalRequestSchema.extend({ workspaceId });

const status = z.enum(["added", "modified", "deleted", "renamed", "copied"]);
const change = z.strictObject({ path: filePath, oldPath: filePath.optional(), status }).refine(
  ({ path, oldPath, status }) => status === "renamed" || status === "copied" ? oldPath !== undefined && path !== oldPath : oldPath === undefined,
);

const resolvedCommits = z.strictObject({ kind: z.literal("commits"), base: sha, head: sha });
const diffHeader = { kind: z.literal("diff"), base: sha, source, diffHash: fingerprint, omittedChanges: whole(MAX_IMPACT_DIFF_BYTES) };
const resolvedDiff = z.strictObject({ ...diffHeader, changes: z.array(change).max(256) });
export const ImpactReplaySchema = z.discriminatedUnion("kind", [resolvedCommits, resolvedDiff, seedInput]);
const publicInput = z.discriminatedUnion("kind", [
  resolvedCommits, z.strictObject(diffHeader), z.strictObject({ kind: z.literal("seeds"), seedCount: whole(256) }),
]);
export const WorkspaceImpactContextSchema = z.strictObject({ version, workspaceId, memberId, analysisId });
const context = WorkspaceImpactContextSchema;
export const ImpactArtifactSchema = z.strictObject({
  context, snapshot: fingerprint, input: ImpactReplaySchema, limits, issuedIds: z.array(z.union([itemId, evidenceId])).max(2048),
});
export const WorkspaceImpactLocalDetailRequestSchema = z.strictObject({
  version, context,
  ids: z.array(z.union([itemId, evidenceId])).min(1).max(100),
});
export const WorkspaceImpactDetailRequestSchema = WorkspaceImpactLocalDetailRequestSchema.extend({ workspaceId });

const stage = z.enum(["scope", "changes", "references", "packages", "http", "relationships", "traversal", "summary", "detail"]);
const coverageStatus = z.enum(["searched", "searched-without-matches", "unavailable", "unsupported", "not-scanned", "truncated"]);
const coverage = z.strictObject({
  stage, status: coverageStatus, code: z.string(), memberId: memberId.optional(),
  path: filePath.optional(), count: z.number().int().positive().optional(),
});

const revision = z.strictObject({
  commit: sha.nullable(), dirty: z.boolean().nullable(), dirtyStatusHash: fingerprint.nullable(),
  scannedContentHash: fingerprint.nullable(),
});
const member = z.strictObject({
  id: memberId, projectId: ProjectIdSchema.nullable(), name: z.string().max(120),
  checkout: z.enum(["resolved", "unavailable", "ambiguous"]), revision, mapRevision: fingerprint.nullable(),
  // Opt-in, never in a V1 response a caller did not ask for (`include: ["checkoutTokens"]`): an opaque
  // digest of the Project id and the source and wiki directory identities this analysis pinned.
  checkoutToken: fingerprint.optional(),
});
const target = z.strictObject({
  memberId, projectId: ProjectIdSchema.nullable(),
  kind: z.enum(["member", "feature", "file", "symbol", "page"]),
  featureId: FeatureIdSchema.optional(), path: filePath.optional(), symbol: symbol.optional(),
  page: z.string().max(256).optional(), pageId: z.string().max(128).nullable().optional(),
});
const location = z.strictObject({
  memberId, path: filePath, basis: z.enum(["current", "base", "head"]),
  commit: sha.nullable(), contentHash: fingerprint.optional(), symbol: symbol.optional(),
  lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
});
const kind = z.enum(["file-change", "file-seed", "symbol-seed", "feature-seed", "feature-reference", "page-reference",
  "package-dependency", "http-observation", "connection", "hand-over"]);
const freshness = z.enum(["observed", "fresh", "stale", "broken", "unknown", "uncaptured", "gap", "none"]);
const review = z.enum(["approved", "unverified", "derived", "none"]);
const match = z.enum(["file", "symbol", "line-range"]);
const evidence = z.strictObject({
  id: evidenceId, kind, from: target.optional(), to: target, freshness, review,
  effect: z.enum(["propagation", "review-only"]).optional(),
  locations: z.array(location), tests: z.array(location),
  change: change.optional(),
  symbols: z.strictObject({ added: z.array(symbol), changed: z.array(symbol), removed: z.array(symbol) }).optional(),
  referenceMatch: match.optional(),
  capture: z.strictObject({ commit: z.string().max(128), clean: z.boolean() }).optional(),
  http: z.strictObject({
    method: z.string().max(16), routeMatch: z.enum(["exact", "compatible", "ambiguous"]),
    serviceResolution: z.enum(["corroborated", "inferred", "unresolved"]),
  }).optional(),
  package: z.strictObject({ name: z.string().max(214), field: z.enum(["dependencies", "devDependencies", "peerDependencies"]) }).optional(),
  connection: z.strictObject({ id: z.string().max(128), verb: z.enum(CONNECTION_VERBS) }).optional(),
});
const item = z.strictObject({
  id: itemId, target, reach: z.enum(["direct", "expanded"]),
  reason: kind, paths: z.array(z.array(evidenceId)), omittedPaths: z.number().int().nonnegative(),
  suggestedReads: z.array(location), suggestedTests: z.array(location),
});
const evidencePointer = evidence.pick({
  id: true, kind: true, from: true, to: true, freshness: true, review: true, effect: true, referenceMatch: true,
});
export const WorkspaceImpactSummarySchema = z.strictObject({
  version, workspaceId: workspaceId.nullable(), analysisId: analysisId.nullable(), context: context.nullable(),
  input: publicInput.nullable(), members: z.array(member), items: z.array(item),
  evidence: z.array(evidencePointer), coverage: z.array(coverage),
  limits, omittedItems: z.number().int().nonnegative(),
});
export const WorkspaceImpactDetailSchema = z.strictObject({
  version, workspaceId, analysisId, evidence: z.array(evidence), coverage: z.array(coverage),
  paths: z.array(z.strictObject({ itemId, evidenceIds: z.array(evidenceId) })),
  omittedEvidence: z.number().int().nonnegative(), omittedPaths: z.number().int().nonnegative(),
});
export type WorkspaceImpactRequest = z.input<typeof WorkspaceImpactRequestSchema>;
export type ImpactInput = z.infer<typeof WorkspaceImpactRequestSchema>["input"];
export type WorkspaceImpactDetailRequest = z.input<typeof WorkspaceImpactDetailRequestSchema>;
export type WorkspaceImpactSummary = z.infer<typeof WorkspaceImpactSummarySchema>;
export type WorkspaceImpactDetail = z.infer<typeof WorkspaceImpactDetailSchema>;
export type ImpactEvidence = z.infer<typeof evidence>;
export type ImpactLocation = z.infer<typeof location>;
export type ImpactTarget = z.infer<typeof target>;
export type ImpactItem = z.infer<typeof item>;
export type ImpactCoverage = z.infer<typeof coverage>;
export type ImpactMember = z.infer<typeof member>;
export type ImpactReplay = z.infer<typeof ImpactReplaySchema>;
export type ImpactContext = z.infer<typeof context>;
export type ImpactArtifact = z.infer<typeof ImpactArtifactSchema>;
export type ImpactChange = z.infer<typeof change>;

// The compact projection narrows these same wire types, including their path and revision checks.
export { coverage as ImpactCoverageSchema, evidence as ImpactEvidenceSchema, location as ImpactLocationSchema,
  member as ImpactMemberSchema, target as ImpactTargetSchema };
