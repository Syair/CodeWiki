/**
 * Tiny in-memory sliding-window rate limiter (ADR-0014 soft cap on
 * agent-expand). Per-process, resets on restart — a soft guard against a
 * runaway agent burning subscription quota, not a security control. The clock
 * is injectable so it's unit-testable without real time.
 */

export type RateDecision = { ok: true } | { ok: false; retryAfterMs: number };

export type RateLimiter = { tryAcquire(now?: number): RateDecision };

export function createRateLimiter(opts: {
  limit: number;
  windowMs: number;
}): RateLimiter {
  const { limit, windowMs } = opts;
  const hits: number[] = [];
  return {
    tryAcquire(now = Date.now()): RateDecision {
      // Drop hits that have aged out of the window.
      while (hits.length > 0 && hits[0] <= now - windowMs) hits.shift();
      if (hits.length >= limit) {
        return { ok: false, retryAfterMs: hits[0] + windowMs - now };
      }
      hits.push(now);
      return { ok: true };
    },
  };
}
