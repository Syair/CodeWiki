/**
 * A metering decorator for the {@link Agent} port. Wraps any agent so every
 * `invoke` reports the prompt it sent and the raw output it got back, then
 * returns the result untouched — a transparent pass-through that preserves
 * streaming (`onChunk`), cancellation, and the exact `{ stdout, stderr, code }`
 * contract callers already depend on.
 *
 * The decorator stays in the framework-agnostic agents layer, so it knows
 * nothing about tokens: it hands the caller the prompt/output *strings* and lets
 * the wiki side estimate (see `token-usage.ts`). That keeps the tokenizer choice
 * — or a future switch to exact CLI `usage` — out of this layer entirely.
 */

import type { Agent, AgentUsage } from "./agent";

/** One observed invocation: the prompt sent and the response received. */
export type AgentCall = {
  prompt: string;
  output: string;
  /** Process exit code (null if killed by signal) — lets sinks weigh retries/failures. */
  code: number | null;
  /** Exact provider usage when the adapter supplies it. */
  usage?: AgentUsage;
};

/**
 * Return an {@link Agent} that calls `onCall` after each invocation with the
 * prompt and output, then yields the underlying result. `onCall` is best-effort:
 * a throwing sink is swallowed so metering can never break a generation run.
 */
export function meteredAgent(
  agent: Agent,
  onCall: (call: AgentCall) => void,
): Agent {
  return {
    id: agent.id,
    version: agent.version,
    model: agent.model,
    effort: agent.effort,
    async invoke(prompt, opts) {
      const res = await agent.invoke(prompt, opts);
      try {
        onCall({
          prompt,
          output: res.stdout,
          code: res.code,
          ...(res.usage ? { usage: res.usage } : {}),
        });
      } catch {
        // metering is observational — never let it surface as a run failure.
      }
      return res;
    },
  };
}
