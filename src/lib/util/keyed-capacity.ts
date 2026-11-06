/**
 * A keyed counting semaphore: callers that share a key share one bounded pool
 * of slots, queued first-come first-served. It knows nothing about what holds
 * a slot — Agent calls (ADR-0007) and decision-provider requests both bound
 * themselves with it, each translating an abandoned wait into its own error.
 */

import { processGlobal } from "./process-global";

/** Rejected for a waiter whose signal aborted before it got a slot. */
export class CapacityWaitAborted extends Error {
  constructor() {
    super("Aborted while waiting for capacity");
    this.name = "CapacityWaitAborted";
  }
}

type Waiter = {
  resolve: (release: () => void) => void;
  /**
   * Rejects with the acquiring copy's own {@link CapacityWaitAborted}: the
   * pool is shared across route bundles, and a waiter dispatched by another
   * bundle's copy must still pass the acquirer's `instanceof`.
   */
  abandon: () => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type Pool = { active: number; limit: number; queue: Waiter[] };
/**
 * Process-wide: generation, refresh and Planning each run in their own route
 * bundle, and a per-bundle Map would give each its own cap (ADR-0007).
 */
const pools = processGlobal("capacity.pools", () => new Map<string, Pool>());

/** The pool for a key; the latest caller's limit wins, so a bound can be retuned live. */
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
      waiter.abandon();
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

/**
 * Wait for a slot in `key`'s pool and resolve with its idempotent release.
 * Rejects with {@link CapacityWaitAborted} when `signal` aborts first; a slot
 * already held is unaffected by its holder's signal.
 */
export function acquireCapacity(input: {
  key: string;
  limit: number;
  signal?: AbortSignal;
}): Promise<() => void> {
  if (input.signal?.aborted) return Promise.reject(new CapacityWaitAborted());
  const pool = poolFor(input.key, input.limit);
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      resolve,
      abandon: () => reject(new CapacityWaitAborted()),
      signal: input.signal,
    };
    if (input.signal) {
      waiter.onAbort = () => {
        const index = pool.queue.indexOf(waiter);
        if (index >= 0) pool.queue.splice(index, 1);
        waiter.abandon();
      };
      input.signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    pool.queue.push(waiter);
    dispatch(input.key, pool);
  });
}
