import { z } from "zod";
import {
  ImpactArtifactSchema, ImpactCoverageSchema, ImpactEvidenceSchema, ImpactLocationSchema,
  ImpactMemberSchema, ImpactTargetSchema, MAX_IMPACT_TIME_MS, WorkspaceImpactLocalRequestSchema,
  WorkspaceImpactRequestSchema, WorkspaceImpactSummarySchema,
} from "./schema";

export const IMPACT_HINT_VERSION = 1;
export const DEFAULT_HINT_BYTES = 3072;
export const DEFAULT_EXPANSION_BYTES = 6144;
export const MAX_COMPACT_BYTES = 8192;
export const MAX_EXPANSION_IDS = 5;

const version = z.literal(IMPACT_HINT_VERSION);
const workspaceId = WorkspaceImpactRequestSchema.shape.workspaceId;
const bytes = z.number().int().min(1024).max(MAX_COMPACT_BYTES);
const mode = z.enum(["auto", "hint"]);
const count = z.number().int().nonnegative();
const alias = z.string().regex(/^c_[a-f0-9]{24}$/);
const context = z.strictObject({ version, workspaceId, id: z.string().regex(/^ih_[a-f0-9]{64}$/) });
const signals = z.strictObject({
  intent: z.enum(["change", "architecture-review"]).optional(),
  scope: z.enum(["local", "shared", "unknown"]).optional(),
  risk: z.enum(["low", "http", "export", "event", "unknown"]).optional(),
  consumers: z.enum(["known", "unknown", "many"]).optional(),
  evidence: z.enum(["available", "stale", "unavailable"]).optional(),
});
const decision = z.strictObject({
  requested: mode,
  selected: z.enum(["independent", "hint", "full", "source-fallback"]),
  reason: z.enum(["explicit-hint", "architecture-review", "known-local", "contract", "event",
    "fan-out", "unknown-risk", "unknown-scope", "shared", "stale", "unavailable", "budget"]),
});
const budget = z.strictObject({ maxCandidates: count.max(16), maxResponseBytes: bytes });
const projection = z.strictObject({ decision, budget, event: z.boolean() });
const limits = ImpactArtifactSchema.shape.limits.omit({
  items: true, summaryBytes: true, detailItems: true, detailBytes: true,
}).partial();

export const LocalImpactHintRequestSchema = WorkspaceImpactLocalRequestSchema.pick({ member: true, input: true }).extend({
  version, mode, signals: signals.optional(), limits: limits.optional(), budget: budget.partial().optional(),
});
export const ImpactHintRequestSchema = LocalImpactHintRequestSchema.extend({ workspaceId });

export const EXPANSION_SECTIONS = ["sourceAnchors", "relationshipPaths", "freshness"] as const;
const sections = z.array(z.enum(EXPANSION_SECTIONS)).min(1).max(EXPANSION_SECTIONS.length);
export const LocalImpactExpandRequestSchema = z.strictObject({
  version, mode: z.literal("expand"), context,
  ids: z.array(alias).min(1).max(25).refine(ids => new Set(ids).size <= MAX_EXPANSION_IDS),
  include: sections.optional(), maxResponseBytes: bytes.optional(),
  timeMs: z.number().int().min(1).max(MAX_IMPACT_TIME_MS).optional(),
});
export const ImpactExpandRequestSchema = LocalImpactExpandRequestSchema.extend({ workspaceId });

// Only the frozen replay and canonical item ids go to disk. The projection determines
// which of those ids a caller could actually have seen, independently of fitSummary.
export const HintArtifactSchema = ImpactArtifactSchema.extend({ projection });

const target = ImpactTargetSchema.omit({ memberId: true, projectId: true, pageId: true }).extend({ member: count });
const gap = ImpactCoverageSchema.omit({ memberId: true }).extend({ member: count.optional() });
const basis = WorkspaceImpactSummarySchema.shape.input;
const omitted = z.strictObject({ candidates: count, evidence: count, paths: count, unknown: z.boolean() });
const semantics = ImpactEvidenceSchema.pick({
  kind: true, freshness: true, review: true, effect: true, referenceMatch: true, http: true, package: true,
  connection: true, change: true,
}).extend({
  strength: z.enum(["input", "manifest-only", "route-only", "reference", "stored", "user-transition"]),
});
const location = ImpactLocationSchema.omit({ memberId: true, contentHash: true }).extend({ member: count });
const candidate = target.extend({
  id: alias.optional(), reach: z.enum(["direct", "expanded"]), via: z.array(count).min(1),
  paths: count, anchor: location.omit({ member: true, commit: true }).optional(),
  searchWithin: z.enum(["member", "feature"]).optional(),
}).refine(row => Boolean(row.anchor) !== Boolean(row.searchWithin));
const common = z.strictObject({
  version, context: context.nullable(), status: z.enum(["bounded", "partial", "unavailable"]),
  overflow: z.literal(true).optional(),
  basis, members: z.array(ImpactMemberSchema.pick({ name: true, checkout: true }).partial({ checkout: true })
    .extend({ id: WorkspaceImpactLocalRequestSchema.shape.member })),
  origin: count.nullable(),
  gaps: z.array(gap), omitted,
  next: z.strictObject({ search: z.array(z.string()), verify: z.array(z.string()), traceDownstream: z.literal(true) }),
});
export const ImpactHintSchema = common.extend({
  ...decision.shape, candidates: z.array(candidate), reasons: z.array(semantics),
});
const expandedEvidence = semantics.extend({
  from: target.optional(), to: target, locations: z.array(location).optional(), tests: z.array(location).optional(),
  capture: ImpactEvidenceSchema.shape.capture, symbols: ImpactEvidenceSchema.shape.symbols,
});
export const ImpactExpansionSchema = common.extend({
  selected: z.literal("expand"), include: sections, hintOmitted: omitted,
  items: z.array(z.strictObject({ id: alias, evidence: z.array(count), paths: z.array(z.array(count)).optional() })),
  evidence: z.array(expandedEvidence),
});

export type ImpactSignals = z.infer<typeof signals>;
export type ImpactDecision = z.infer<typeof decision>;
export type HintProjection = z.infer<typeof projection>;
export type HintArtifact = z.infer<typeof HintArtifactSchema>;
export type HintContext = z.infer<typeof context>;
export type ImpactHintRequest = z.infer<typeof LocalImpactHintRequestSchema>;
export type ImpactExpandRequest = z.infer<typeof LocalImpactExpandRequestSchema>;
export type ImpactHint = z.infer<typeof ImpactHintSchema>;
export type ImpactExpansion = z.infer<typeof ImpactExpansionSchema>;
export type HintEvidence = z.infer<typeof semantics>;
