import { describe, expect, it } from "vitest";
import { acquireAgentCapacity, capacityLimitedAgent } from "./capacity";
import { createFakeAgent } from "@/test/agents";

describe("global Agent capacity", () => {
  it("bounds combined foreground and speculative work by project", async () => {
    let active = 0;
    let maxActive = 0;
    const run = async () => {
      const release = await acquireAgentCapacity({ key: "project-capacity", limit: 2 });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      release();
    };

    await Promise.all(Array.from({ length: 6 }, run));
    expect(maxActive).toBe(2);
  });

  it("cancels a queued speculative waiter without affecting active work", async () => {
    const release = await acquireAgentCapacity({ key: "project-cancel", limit: 1 });
    const controller = new AbortController();
    const queued = acquireAgentCapacity({
      key: "project-cancel",
      limit: 1,
      signal: controller.signal,
    });
    controller.abort();

    await expect(queued).rejects.toThrow("Cancelled");
    release();
    const next = await acquireAgentCapacity({ key: "project-cancel", limit: 1 });
    next();
  });
});

it("reports queue-only cancellation and releases capacity despite observer failures", async () => {
  const key = "timing-cancel";
  const release = await acquireAgentCapacity({ key, limit: 1 });
  const fake = createFakeAgent({ respond: "ok" });
  const agent = capacityLimitedAgent(fake, { key, limit: 1 });
  const events: string[] = [];
  const controller = new AbortController();
  const pending = agent.invoke("queued", { signal: controller.signal, onTiming: event => events.push(event.stage) });
  controller.abort();
  await expect(pending).rejects.toThrow("Cancelled");
  expect(events).toEqual(["queue"]);
  expect(fake.calls).toHaveLength(0);
  release();
  await expect(agent.invoke("run", { onTiming() { throw new Error("observer"); } })).resolves.toHaveProperty("code", 0);
  await expect(agent.invoke("next")).resolves.toHaveProperty("code", 0);
});
