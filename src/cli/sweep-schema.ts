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
