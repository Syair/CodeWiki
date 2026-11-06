import type { Agent } from "./agent";
import { AgentCancelledError } from "./cancellation";

/**
 * Default per-project Agent calls in flight (ADR-0007). Page writing time is
 * dominated by the model's own output, not by local work, so batch wall-clock
 * scales with this bound; provider capacity refusals are retried once rather
 * than lowering it for everyone. `CODEWIKI_AGENT_CONCURRENCY` overrides.
 */
export const DEFAULT_GLOBAL_AGENT_CAPACITY = 5;

type Waiter = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type Pool = { active: number; limit: number; queue: Waiter[] };
const pools = new Map<string, Pool>();

function poolFor(key: string, limit: number): Pool {
  const existing = pools.get(key);
  if (existing) {
    existing.limit = Math.max(1, limit);
    return existing;
  }
  const pool = { active: 0, limit: Math.max(1, limit), queue: [] };
  pools.set(key, pool);
  return pool;
}

function dispatch(key: string, pool: Pool): void {
  while (pool.active < pool.limit && pool.queue.length > 0) {
    const waiter = pool.queue.shift()!;
    if (waiter.signal?.aborted) {
      waiter.reject(new AgentCancelledError());
      continue;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    pool.active += 1;
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      pool.active -= 1;
      dispatch(key, pool);
      if (pool.active === 0 && pool.queue.length === 0) pools.delete(key);
    });
  }
}

export function acquireAgentCapacity(input: {
  key: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<() => void> {
  if (input.signal?.aborted) return Promise.reject(new AgentCancelledError());
  const pool = poolFor(input.key, input.limit ?? DEFAULT_GLOBAL_AGENT_CAPACITY);
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { resolve, reject, signal: input.signal };
    if (input.signal) {
      waiter.onAbort = () => {
        const index = pool.queue.indexOf(waiter);
        if (index >= 0) pool.queue.splice(index, 1);
        reject(new AgentCancelledError());
      };
      input.signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    pool.queue.push(waiter);
    dispatch(input.key, pool);
  });
}

export function capacityLimitedAgent(
  agent: Agent,
  input: { key: string; limit?: number },
): Agent {
  return {
    ...agent,
    async invoke(prompt, opts = {}) {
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
    },
  };
}

export function configuredAgentCapacity(): number {
  const parsed = Number.parseInt(process.env.CODEWIKI_AGENT_CONCURRENCY ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GLOBAL_AGENT_CAPACITY;
}
