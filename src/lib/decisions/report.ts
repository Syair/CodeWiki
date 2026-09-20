import { z } from "zod";

const count = z.number().int().nonnegative();
export const DecisionReviewReportSchema = z.object({
  at: z.string(),
  task: z.literal("consolidation"),
  mode: z.enum(["shadow", "active"]),
  provider: z.string().max(64),
  model: z.string().max(128),
  outcome: z.enum(["shadow", "accelerated", "fallback", "cancelled"]),
  reason: z.enum(["cancelled", "timeout", "unavailable", "authentication", "rate-limit",
    "provider-error", "network-error", "invalid-response", "input-limit", "uncertain"]).optional(),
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
