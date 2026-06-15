import { describe, it, expect } from "vitest";
import { createRateLimiter } from "./rate-limit";

describe("createRateLimiter", () => {
  it("allows up to `limit` within the window, then blocks with retry-after", () => {
    const rl = createRateLimiter({ limit: 2, windowMs: 1000 });
    expect(rl.tryAcquire(0).ok).toBe(true);
    expect(rl.tryAcquire(100).ok).toBe(true);
    const blocked = rl.tryAcquire(200);
    expect(blocked).toEqual({ ok: false, retryAfterMs: 800 }); // hits[0]=0, +1000-200
  });

  it("frees a slot once the oldest hit ages out of the window", () => {
    const rl = createRateLimiter({ limit: 1, windowMs: 1000 });
    expect(rl.tryAcquire(0).ok).toBe(true);
    expect(rl.tryAcquire(500).ok).toBe(false);
    expect(rl.tryAcquire(1000).ok).toBe(true); // the hit at 0 has aged out
  });
});
