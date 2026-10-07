import { z } from "zod";
import { StatusReportSchema } from "./status-schema";

/**
 * The shape `codewiki sweep --json` prints. It is the run's record for the
 * person or CI step that started it, and the input `codewiki pr-body` and
 * `codewiki pr --from` read. CodeWiki never reads it back (ADR-0040). `schemaVersion`
 * changes only when a field changes meaning or goes away.
 */
export const SWEEP_SCHEMA_VERSION = 1;

const candidate = z.object({
  slug: z.string(),
  staleRatio: z.number(),
  lagCommits: z.number().int().nullable(),
});

const impactPage = z.object({ slug: z.string(), confidence: z.number(), evidenceId: z.string() });

/**
 * With `--since`, the impact plan that scoped the selection (COD-210): what
 * changed, which Pages it would refresh and why, which it lists for review,
 * which it excluded, and what it could not see. `planId` names the full plan,
 * evidence chains included, which a dry run reproduces exactly.
 */
const impact = z.object({
  version: z.number().int(),
  planId: z.string(),
  mode: z.string(),
  revision: z.object({ before: z.string(), after: z.string() }),
  /**
   * The revision `--since` named and the commit it resolved to. The plan runs
   * from that commit's merge base with HEAD (`revision.before`), so it covers
   * only the commits HEAD has and `<rev>` lacks, as `git log <rev>..HEAD`
   * lists them; `ancestor` is false when `<rev>` had diverged from HEAD and
   * the two differ.
   */
  since: z.object({ revision: z.string(), commit: z.string(), ancestor: z.boolean() }),
  changed: z.object({ files: z.number().int(), withSymbols: z.number().int(), unsupported: z.array(z.string()) }),
  selected: z.array(impactPage.extend({ reason: z.string() })),
  excluded: z.array(z.object({ slug: z.string(), reason: z.string(), confidence: z.number() })),
  revalidate: z.array(z.string()),
  review: z.array(impactPage),
  fallback: z.string().nullable(),
  estimate: z.object({
    agentCalls: z.number().int(),
    inputTokens: z.number(),
    agentCallsAvoided: z.number().int(),
    inputTokensAvoided: z.number(),
    /** Selected Pages a Refresh turns away before any Agent call; absent from plans that did not count them. */
    turnedAway: z.number().int().optional(),
  }),
  uncertainty: z.array(z.string()),
});

const pageOutcome = z.object({
  slug: z.string(),
  status: z.string(),
  /** What was done, or why nothing was, in the words the reader shows. */
  message: z.string(),
  editsApplied: z.number().int().nullable(),
});

export const SweepReportSchema = z.object({
  schemaVersion: z.literal(SWEEP_SCHEMA_VERSION),
  mode: z.enum(["dry-run", "refresh"]),
  target: StatusReportSchema.shape.target,
  authority: z.enum(["human", "direct", "unattended"]),
  basis: StatusReportSchema.shape.basis,
  summary: StatusReportSchema.shape.summary,
  selection: z.object({
    selected: z.array(candidate),
    skipped: z.array(
      z.object({
        slug: z.string(),
        /** `not-found`, or the action the Page's verdict recommends instead (`none` for nothing). */
        reason: z.string(),
        detail: z.string(),
      }),
    ),
    deferred: z.array(candidate),
  }),
  /** Present only with `--since`. Optional, so records written before it still parse. */
  impact: impact.optional(),
  caps: z.object({
    maxPages: z.number().int().positive().nullable(),
    maxAgentCalls: z.number().int().positive().nullable(),
    maxEstTokens: z.number().int().positive().nullable(),
  }),
  /** The refresh run; null for a dry run, or when nothing was selected. */
  run: z
    .object({
      agent: z.object({ id: z.string(), model: z.string().nullable(), effort: z.string().nullable() }),
      /** The Run anchor every refreshed Page was stamped at; null when the run was refused. */
      anchor: z.object({ sha: z.string(), trunk: z.string(), ref: z.string() }).nullable(),
      /** The cap that stopped the run early, or null. */
      stoppedBy: z.enum(["max-agent-calls", "max-est-tokens", "interrupted"]).nullable(),
      metrics: z.object({
        agentCalls: z.number().int(),
        inputTokens: z.number(),
        outputTokens: z.number(),
        elapsedMs: z.number(),
      }),
      pages: z.array(pageOutcome),
    })
    .nullable(),
});

export type SweepReport = z.infer<typeof SweepReportSchema>;

/**
 * How many entries of one list a person-facing rendering of the record
 * shows (the sweep's text, the PR body). A broad change can list dozens of
 * Pages; the record keeps them all, and the rendering counts the rest.
 */
const SHOWN_PER_LIST = 20;

export function boundedList<T>(
  items: readonly T[],
  line: (item: T) => string,
  rest: (count: number) => string,
): string[] {
  const shown = items.slice(0, SHOWN_PER_LIST).map(line);
  return items.length > SHOWN_PER_LIST ? [...shown, rest(items.length - SHOWN_PER_LIST)] : shown;
}
