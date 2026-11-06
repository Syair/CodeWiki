/**
 * The wire shapes more than one surface prints or reads, declared once as zod
 * beside the domain lists they enumerate: the Live endpoint's output schemas,
 * `codewiki status --json`, and every reader of a Missing-evidence
 * confirmation (the app routes and `codewiki revalidate`). A schema whose
 * domain type is declared elsewhere is held equal to it at compile time, so
 * a field or enum value added to one and not the other fails the build
 * instead of failing the SDK's output check (or a caller's parse) at runtime.
 *
 * Client-safe: zod and constant lists only.
 */

import { z } from "zod";
import type { RefStatus } from "@/lib/drift/classify";
import { CHECKOUT_REFUSAL_CODES } from "./checkout-refusal";
import { REPAIR_ACTIONS } from "./freshness-summary";
import type { FreshnessTone, RepairAction } from "./freshness-verdict";
import type { PageFreshness } from "./page-freshness";
import { CHECKOUT_REMEDIES } from "./placement-summary";
import { ROLES } from "./schema";

/** True only when `A` and `B` are the same type, both ways. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const REF_STATUSES = ["fresh", "stale", "broken", "unknown"] as const;
true satisfies Same<(typeof REF_STATUSES)[number], RefStatus>;

const FRESHNESS_TONES = ["none", "note", "warning", "alert"] as const;
true satisfies Same<(typeof FRESHNESS_TONES)[number], FreshnessTone>;
true satisfies Same<(typeof REPAIR_ACTIONS)[number], RepairAction>;

export const RefStatusSchema = z.enum(REF_STATUSES);
export const RepairActionSchema = z.enum(REPAIR_ACTIONS);
export const CheckoutRemedySchema = z.enum(CHECKOUT_REMEDIES);

/** A sha as git prints one and a Page stores one: short or full lowercase hex. */
export const SHA_PATTERN = /^[0-9a-f]{4,64}$/;
export const ShaSchema = z.string().regex(SHA_PATTERN);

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

/** More values than any Page holds evidence for; a bound, not a policy. */
export const MAX_CONFIRMED_SHAS = 64;
const SHA_RULE = "each sha must be 4 to 64 hex characters";
const SHAS_RULE = `shas must list 1 to ${MAX_CONFIRMED_SHAS} values`;
const READ_AT_RULE = "readAt must be a whole number of epoch milliseconds at or above 0";

/**
 * A human's **Missing-evidence confirmation** as any surface receives one
 * (ADR-0059): 1 to 64 distinct shas of 4 to 64 hex characters (lowercased,
 * so a value and its uppercase spelling count once), and the refusal's
 * `readAt`, a whole number of epoch ms at or above 0. It only keeps
 * malformed data out: the shas are compared with the Page's stored values as
 * strings and never reach a git argv, and Monotone capture judges the rest.
 */
export const MissingEvidenceConfirmationSchema = z.object(
  {
    shas: z
      .array(
        z
          .string({ error: SHA_RULE })
          .trim()
          .toLowerCase()
          .regex(SHA_PATTERN, { error: SHA_RULE }),
        { error: SHAS_RULE },
      )
      .min(1, { error: SHAS_RULE })
      .max(MAX_CONFIRMED_SHAS, { error: SHAS_RULE })
      .superRefine((shas, ctx) => {
        const twice = shas.find((sha, index) => shas.indexOf(sha) !== index);
        if (twice !== undefined) ctx.addIssue({ code: "custom", message: `sha ${twice} is listed twice` });
      }),
    readAt: z
      .number({ error: READ_AT_RULE })
      .int({ error: READ_AT_RULE })
      .min(0, { error: READ_AT_RULE })
      .max(Number.MAX_SAFE_INTEGER, { error: READ_AT_RULE }),
  },
  { error: "expected an object with shas and readAt" },
);

/**
 * Read a confirmation off the wire, or say why it is not one, in the words
 * every surface prints after its own lead-in.
 */
export function readMissingEvidenceConfirmation(
  raw: unknown,
):
  | { ok: true; confirmation: z.output<typeof MissingEvidenceConfirmationSchema> }
  | { ok: false; why: string; field: "shas" | "readAt" | null } {
  const parsed = MissingEvidenceConfirmationSchema.safeParse(raw);
  if (parsed.success) return { ok: true, confirmation: parsed.data };
  const issue = parsed.error.issues[0];
  const field = issue?.path[0];
  return {
    ok: false,
    why: issue?.message ?? "malformed",
    field: field === "shas" || field === "readAt" ? field : null,
  };
}
