/**
 * The wire shapes more than one surface prints or reads, declared once as zod
 * beside the domain lists they enumerate: the Live endpoint's output schemas,
 * and `codewiki status --json`. A schema whose
 * domain type is declared elsewhere is held equal to it at compile time, so
 * a field or enum value added to one and not the other fails the build
 * instead of failing the SDK's output check (or a caller's parse) at runtime.
 *
 * Client-safe: zod and constant lists only.
 */

import { z } from "zod";
import type { RefStatus } from "@/lib/drift/classify";
import type { CoverageReport } from "@/lib/wiki/coverage/coverage";
import { STORED_SHA_PATTERN } from "@/lib/git-object-name";
import { CHECKOUT_REFUSAL_CODES } from "@/lib/wiki/placement/checkout-refusal";
import { REPAIR_ACTIONS, type FreshnessTone } from "@/lib/wiki/freshness/freshness-verdict";
import type { PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { CHECKOUT_REMEDIES } from "@/lib/wiki/placement/placement-summary";
import { CapabilitySchema, ROLES } from "@/lib/wiki/page/schema";
import type { CapabilityHit } from "@/lib/wiki/search/capability-search";

/** True only when `A` and `B` are the same type, both ways. */
export type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const REF_STATUSES = ["fresh", "stale", "broken", "unknown"] as const;
true satisfies Same<(typeof REF_STATUSES)[number], RefStatus>;

const FRESHNESS_TONES = ["none", "note", "warning", "alert"] as const;
true satisfies Same<(typeof FRESHNESS_TONES)[number], FreshnessTone>;

export const RefStatusSchema = z.enum(REF_STATUSES);
export const RepairActionSchema = z.enum(REPAIR_ACTIONS);
export const CheckoutRemedySchema = z.enum(CHECKOUT_REMEDIES);

export const ShaSchema = z.string().regex(STORED_SHA_PATTERN);

/** A Page as results name it (ADR-0020): identity, title and its canonical URL. */
export const PageRefSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  url: z.string(),
});
export type PageRef = z.infer<typeof PageRefSchema>;
true satisfies Same<PageRef, CoverageReport["areas"][number]["overview"]>;

const FlaggedReferenceSchema = z.object({
  path: z.string(),
  symbol: z.string().optional(),
  lines: z.tuple([z.number(), z.number()]).optional(),
  reason: z.string(),
});

/** The one freshness verdict an Agent reads beside a Page (ADR-0041). */
export const PageFreshnessSchema = z.object({
  state: RefStatusSchema,
  tone: z.enum(FRESHNESS_TONES),
  headline: z.string(),
  reason: z.string(),
  recommended: RepairActionSchema.nullable(),
  alternates: z.array(RepairActionSchema),
  humanOnly: z.array(RepairActionSchema),
  remedy: z.object({ kind: CheckoutRemedySchema, instruction: z.string() }).nullable(),
  missing: z.array(z.string()),
  lag: z.string(),
  lagCommits: z.number().nullable(),
  basis: z.string().nullable(),
  basisFacts: z.array(z.string()),
  identityError: z.string().nullable(),
  references: z.number(),
  role: z.enum(ROLES),
  changed: z.array(FlaggedReferenceSchema.extend({ status: z.enum(["stale", "broken"]) })),
  unchecked: z.array(FlaggedReferenceSchema),
  checkoutBehind: z.array(FlaggedReferenceSchema),
});
true satisfies Same<z.infer<typeof PageFreshnessSchema>, PageFreshness>;

/**
 * The fields a Checkout refusal carries beside its `message` (ADR-0059), for
 * a result that may or may not be one: which Checkout remedy, and the Page's
 * evidence values behind it.
 */
export const CheckoutRefusalFieldsShape = {
  code: z.enum(CHECKOUT_REFUSAL_CODES).optional(),
  remedy: CheckoutRemedySchema.nullable().optional(),
  values: z.array(z.string()).optional(),
  readAt: z.number().nullable().optional(),
};

/**
 * A Capability as a caller writes one and a search returns one: the authored
 * fields of {@link CapabilitySchema}, without the hashes CodeWiki stamps at
 * capture and never takes from a caller (ADR-0025, ADR-0057).
 */
export const CapabilityWireSchema = CapabilitySchema.omit({ body_hash: true, signature_hash: true });

/** A capability search hit: the Capability, where it is documented, and its drift. */
export const CapabilityHitSchema = CapabilityWireSchema.extend({
  page: z.object({ slug: z.string(), title: z.string() }),
  score: z.number(),
  stale: z.boolean(),
  driftState: RefStatusSchema,
  verifiable: z.boolean(),
  checkoutBehind: z.boolean(),
});
true satisfies Same<z.infer<typeof CapabilityHitSchema>, CapabilityHit>;
