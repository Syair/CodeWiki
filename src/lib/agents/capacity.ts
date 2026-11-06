import { readEnvInt } from "@/lib/util/fail-closed-env";
import { decorateAgent, type Agent } from "./agent";
import { AgentCancelledError } from "./cancellation";
import { acquireCapacity, CapacityWaitAborted } from "@/lib/util/keyed-capacity";

/**
 * Default per-project Agent calls in flight (ADR-0007). Page writing time is
 * dominated by the model's own output, not by local work, so batch wall-clock
 * scales with this bound; provider capacity refusals are retried once rather
 * than lowering it for everyone. `CODEWIKI_AGENT_CONCURRENCY` overrides.
 */
const DEFAULT_GLOBAL_AGENT_CAPACITY = 5;

/**
 * Wait for a slot in `key`'s Agent pool (default {@link DEFAULT_GLOBAL_AGENT_CAPACITY}),
 * an abandoned wait surfacing as the Agent boundary's {@link AgentCancelledError}.
 */
async function acquireAgentCapacity(input: {
  key: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<() => void> {
  try {
    return await acquireCapacity({ ...input, limit: input.limit ?? DEFAULT_GLOBAL_AGENT_CAPACITY });
  } catch (error) {
    throw error instanceof CapacityWaitAborted ? new AgentCancelledError() : error;
  }
}

export function capacityLimitedAgent(
  agent: Agent,
  input: { key: string; limit?: number },
): Agent {
  return decorateAgent(agent, async (prompt, opts = {}) => {
    const queuedAt = performance.now();
    const report = (stage: "queue" | "agent-execution", durationMs: number) => {
      try { opts.onTiming?.({ stage, durationMs }); } catch { /* best-effort telemetry */ }
    };
    let queueMs = 0;
    let release: () => void;
    try {
      release = await acquireAgentCapacity({ key: input.key, limit: input.limit, signal: opts.signal });
    } finally {
      queueMs = Math.max(0, performance.now() - queuedAt);
      report("queue", queueMs);
    }
    const executionAt = performance.now();
    try {
      const result = await agent.invoke(prompt, opts);
      return { ...result, ...(result.invocation ? { invocation: {
        ...result.invocation, queueMs, executionMs: Math.max(0, performance.now() - executionAt),
      } } : {}) };
    } finally {
      report("agent-execution", Math.max(0, performance.now() - executionAt));
      release();
    }
  });
}

export function configuredAgentCapacity(): number {
  return readEnvInt("CODEWIKI_AGENT_CONCURRENCY", process.env.CODEWIKI_AGENT_CONCURRENCY, {
    fallback: DEFAULT_GLOBAL_AGENT_CAPACITY,
  });
}
