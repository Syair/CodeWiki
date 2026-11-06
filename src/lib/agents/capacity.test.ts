import { expect, it } from "vitest";
import { acquireCapacity } from "@/lib/util/keyed-capacity";
import { AgentCancelledError } from "./cancellation";
import { capacityLimitedAgent } from "./capacity";
import { createFakeAgent } from "@/test/agents";

it("reports queue-only cancellation and releases capacity despite observer failures", async () => {
  const key = "timing-cancel";
  const release = await acquireCapacity({ key, limit: 1 });
  const fake = createFakeAgent({ respond: "ok" });
  const agent = capacityLimitedAgent(fake, { key, limit: 1 });
  const events: string[] = [];
  const controller = new AbortController();
  const pending = agent.invoke("queued", { signal: controller.signal, onTiming: event => events.push(event.stage) });
  controller.abort();
  await expect(pending).rejects.toBeInstanceOf(AgentCancelledError);
  expect(events).toEqual(["queue"]);
  expect(fake.calls).toHaveLength(0);
  release();
  await expect(agent.invoke("run", { onTiming() { throw new Error("observer"); } })).resolves.toHaveProperty("code", 0);
  await expect(agent.invoke("next")).resolves.toHaveProperty("code", 0);
});
