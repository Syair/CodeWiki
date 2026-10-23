import { z } from "zod";
import { CHECKOUT_REMEDIES } from "@/lib/wiki/citations/placement-summary";

/**
 * The shape `codewiki status --json` prints: the reading `/wiki/drift` shows
 * (ADR-0041's Page-centric summary, the Trunk basis), the clone facts that
 * qualify it, and one row per Page. It is a report for this run, never read
 * back by CodeWiki (ADR-0040): `schemaVersion` exists for the scripts and CI
 * steps that consume it, and changes only when a field changes meaning or
 * goes away. Adding a field does not bump it.
 */
export const STATUS_SCHEMA_VERSION = 1;

const REPAIR_ACTION = z.enum(["refresh", "regenerate", "revalidate", "investigate"]);
const DRIFT_STATE = z.enum(["fresh", "stale", "broken", "unknown"]);
const REMEDY = z.enum(CHECKOUT_REMEDIES);
const SHA = z.string().regex(/^[0-9a-f]{4,64}$/);

const lag = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("known"),
    commits: z.number().int().nonnegative(),
    spanMs: z.number().nonnegative(),
    anchoredAt: z.number().nullable(),
  }),
  z.object({ kind: z.literal("unknown"), cause: z.string(), reason: z.string() }),
]);

const figures = z.object({
  citingPages: z.number().int().nonnegative(),
  unreadable: z.number().int().nonnegative(),
  needAttention: z.number().int().nonnegative(),
  byAction: z.record(REPAIR_ACTION, z.number().int().nonnegative()),
  byDrift: z.record(DRIFT_STATE, z.number().int().nonnegative()),
  byRemedy: z.record(REMEDY, z.number().int().nonnegative()),
  wrongRepository: z.number().int().nonnegative(),
  lag: z.object({
    known: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    unknownByCause: z.record(z.string(), z.number().int().nonnegative()),
    p50: z.number().nullable(),
    p90: z.number().nullable(),
    max: z.object({ commits: z.number(), spanMs: z.number() }).nullable(),
  }),
  oldestAnchor: z
    .object({ sha: z.string(), ageMs: z.number().nullable(), pages: z.number().int() })
    .nullable(),
});

export const StatusReportSchema = z.object({
  schemaVersion: z.literal(STATUS_SCHEMA_VERSION),
  target: z.object({ source: z.string(), wiki: z.string() }),
  /** The sweep's refusal (no git); every other field then reads empty. */
  sweepFailure: z.string().nullable(),
  basis: z.object({
    trunk: z.string().nullable(),
    /** The trunk was detected, not declared in policy.json. */
    trunkDetected: z.boolean(),
    /** The Trunk basis Lag was counted on; null with `failure` naming why. */
    trunkBasis: z
      .object({
        ref: z.string(),
        tip: SHA,
        label: z.string(),
        tipAt: z.number(),
        unpushed: z.number().int().nullable(),
      })
      .nullable(),
    failure: z.string().nullable(),
    head: SHA.nullable(),
    tracking: z.object({ ref: z.string(), tip: SHA }).nullable(),
    local: z.object({ tip: SHA }).nullable(),
    /** The local trunk against the Tracking ref, as of the last fetch. */
    comparison: z
      .object({ trackingOnly: z.number().int(), localOnly: z.number().int() })
      .nullable(),
    lastFetchAt: z.string().datetime().nullable(),
    shallow: z.boolean(),
    partialFilters: z.array(z.string()),
    gitVersion: z.string().nullable(),
    shape: z.enum(["in-repo", "wiki-repository", "undecided"]),
    codeRoot: z.object({
      state: z.enum([
        "n/a",
        "not-recorded",
        "unverifiable-shallow",
        "verified",
        "mismatch",
        "invalid",
        "unchecked",
      ]),
      value: z.string().nullable(),
    }),
    identityError: z.string().nullable(),
    /** What else qualifies the basis, one phrase each, as the dashboard prints them. */
    facts: z.array(z.string()),
  }),
  summary: figures.extend({
    citingNothing: z.number().int().nonnegative(),
    areas: figures,
  }),
  pages: z.array(
    z.object({
      slug: z.string(),
      title: z.string().nullable(),
      drift: DRIFT_STATE,
      citations: z.number().int().nullable(),
      staleRatio: z.number(),
      lag,
      headline: z.string(),
      recommended: REPAIR_ACTION.nullable(),
      alternates: z.array(REPAIR_ACTION),
      humanOnly: z.array(REPAIR_ACTION),
      remedy: REMEDY.nullable(),
      wrongRepository: z.boolean(),
    }),
  ),
});

export type StatusReport = z.infer<typeof StatusReportSchema>;
