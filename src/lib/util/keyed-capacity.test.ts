import { describe, expect, it } from "vitest";
import { acquireCapacity, CapacityWaitAborted } from "./keyed-capacity";

describe("acquireCapacity", () => {
  it("bounds combined foreground and speculative work by key", async () => {
    let active = 0;
    let maxActive = 0;
    const run = async () => {
      const release = await acquireCapacity({ key: "project-capacity", limit: 2 });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      release();
    };

    await Promise.all(Array.from({ length: 6 }, run));
    expect(maxActive).toBe(2);
  });

  it("cancels a queued waiter without affecting active work", async () => {
    const release = await acquireCapacity({ key: "project-cancel", limit: 1 });
    const controller = new AbortController();
    const queued = acquireCapacity({
      key: "project-cancel",
      limit: 1,
      signal: controller.signal,
    });
    controller.abort();

    await expect(queued).rejects.toBeInstanceOf(CapacityWaitAborted);
    release();
    const next = await acquireCapacity({ key: "project-cancel", limit: 1 });
    next();
  });
});
