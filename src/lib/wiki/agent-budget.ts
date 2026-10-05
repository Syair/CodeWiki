import type { Agent, AgentResult } from "@/lib/agents";
import { estimateTokens } from "./token-usage";

/** What a budgeted run may spend; an absent field is no limit. */
export type AgentBudget = {
  maxCalls?: number;
  /** Estimated prompt plus response tokens, provider counts when reported. */
  maxEstTokens?: number;
};

export type BudgetExhausted = "max-agent-calls" | "max-est-tokens";

export type BudgetedAgent = {
  agent: Agent;
  /** Which limit stopped the run, or null while none has. */
  exhausted(): BudgetExhausted | null;
  spent(): { calls: number; estTokens: number };
};

/**
 * The exit code a CLI Agent reports when it was cancelled. A refused call
 * answers with it, so the pipeline reads the refusal as the cancellation it
 * is, never as an Agent failure to retry or fall back from.
 */
const CANCELLED_EXIT_CODE = 143;

/**
 * Bound an Agent by calls and by estimated tokens, for a run a person caps in
 * advance (`codewiki sweep --max-agent-calls`, `--max-est-tokens`). A call is
 * refused before it starts when it would pass either limit: its prompt counts
 * toward the token limit up front, its response once it returns. The first
 * refusal aborts `abort`, so every Page not yet started ends cancelled
 * instead of each meeting its own refusal.
 *
 * Calls already running when a limit is reached finish, so concurrent calls
 * can carry the token total past its limit by what they were already
 * spending; the limit bounds what is started, never what is in flight.
 */
export function budgetedAgent(
  base: Agent,
  budget: AgentBudget,
  abort: AbortController,
): BudgetedAgent {
  let calls = 0;
  let estTokens = 0;
  let exhausted: BudgetExhausted | null = null;
  const refuse = (why: BudgetExhausted): AgentResult => {
    exhausted ??= why;
    abort.abort();
    return { stdout: "", stderr: `codewiki: budget reached (${why})`, code: CANCELLED_EXIT_CODE };
  };
  const agent: Agent = {
    id: base.id,
    version: base.version,
    model: base.model,
    effort: base.effort,
    toolChannel: base.toolChannel,
    async invoke(prompt, opts) {
      if (exhausted) return refuse(exhausted);
      if (budget.maxCalls !== undefined && calls >= budget.maxCalls) {
        return refuse("max-agent-calls");
      }
      const promptTokens = estimateTokens(prompt);
      if (budget.maxEstTokens !== undefined && estTokens + promptTokens > budget.maxEstTokens) {
        return refuse("max-est-tokens");
      }
      calls += 1;
      estTokens += promptTokens;
      const result = await base.invoke(prompt, opts);
      // Provider counts replace the estimate when the Agent reports them.
      estTokens +=
        result.usage !== undefined
          ? result.usage.outputTokens + Math.max(0, result.usage.inputTokens - promptTokens)
          : estimateTokens(result.stdout);
      return result;
    },
  };
  return {
    agent,
    exhausted: () => exhausted,
    spent: () => ({ calls, estTokens }),
  };
}
