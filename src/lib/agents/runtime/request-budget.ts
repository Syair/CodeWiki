import { estimateTokens } from "../token-usage";

export type RequestBudgetStop = "request-limit" | "input-limit" | "retrieval-limit";

export class RequestBudgetError extends Error {
  constructor(readonly limit: RequestBudgetStop) {
    super("The Agent request budget was exhausted.");
  }
}

/** Owned by the calling run and shared across all of its invocations. */
export function createRequestLedger(limits: {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}) {
  let requests = 0;
  let estimatedInputTokens = 0;
  let peakInputTokens = 0;
  return {
    get remaining() { return limits.requests - requests; },
    maxOutputTokens: limits.outputTokens,
    charge(serializedRequest: string): void {
      if (requests >= limits.requests) throw new RequestBudgetError("request-limit");
      const estimated = estimateTokens(serializedRequest);
      if (estimated > limits.inputTokens) throw new RequestBudgetError("input-limit");
      requests++;
      estimatedInputTokens += estimated;
      peakInputTokens = Math.max(peakInputTokens, estimated);
    },
    usage: () => ({ requests, estimatedInputTokens, peakInputTokens }),
  };
}

export type RequestLedger = ReturnType<typeof createRequestLedger>;
