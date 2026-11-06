import { z } from "zod";
import { DECISION_TASKS } from "./catalog";
import { DECISION_FAILURES } from "./provider";

const count = z.number().int().nonnegative();
export const DecisionReviewReportSchema = z.object({
  at: z.string(),
  task: z.enum(DECISION_TASKS),
  policyVersion: z.string().max(64).optional(),
  baselineAgent: z.string().max(64).optional(),
  baselineModel: z.string().max(128).optional(),
  baselineEffort: z.string().max(32).optional(),
  rawCompared: count.optional(),
  rawDisagreements: count.optional(),
  contextCharsBefore: count.optional(),
  contextCharsAfter: count.optional(),
  contextSummariesOmitted: count.optional(),
  decisionCacheHit: z.boolean().optional(),
  mode: z.enum(["shadow", "active"]),
  provider: z.string().max(64),
  model: z.string().max(128),
  outcome: z.enum(["shadow", "accelerated", "filtered", "fallback", "cancelled"]),
  // A pass's own failures, plus a completed pass that abstained on some candidates.
  reason: z.enum([...DECISION_FAILURES, "uncertain"]).optional(),
  candidates: count,
  accepted: count,
  abstained: count,
  compared: count,
  disagreements: count,
  requests: count,
  avoidedAgentCalls: count,
  decisionMs: z.number().nonnegative(),
  totalMs: z.number().nonnegative(),
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  baseline: z.enum(["completed", "failed", "not-run"]),
}).strip();
export type DecisionReviewReport = z.infer<typeof DecisionReviewReportSchema>;
