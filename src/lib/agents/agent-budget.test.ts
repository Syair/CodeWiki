import { describe, expect, it } from "vitest";
import type { Agent, AgentResult } from "@/lib/agents/agent";
import { budgetedAgent } from "./agent-budget";

/** An Agent that answers every prompt with `reply`, counting what reached it. */
function echoAgent(reply: string, usage?: AgentResult["usage"]) {
  const prompts: string[] = [];
  const agent: Agent = {
    id: "echo",
    version: null,
    model: null,
    effort: null,
    toolChannel: null,
    async invoke(prompt) {
      prompts.push(prompt);
      return { stdout: reply, stderr: "", code: 0, ...(usage ? { usage } : {}) };
    },
  };
  return { agent, prompts };
}

describe("budgetedAgent", () => {
  it("passes calls through until the call limit, then refuses as a cancellation and aborts the run", async () => {
    const base = echoAgent("ok");
    const abort = new AbortController();
    const budget = budgetedAgent(base.agent, { maxCalls: 2 }, abort);

    expect((await budget.agent.invoke("one", { cwd: process.cwd() })).stdout).toBe("ok");
    expect((await budget.agent.invoke("two", { cwd: process.cwd() })).stdout).toBe("ok");
    expect(abort.signal.aborted).toBe(false);

    const refused = await budget.agent.invoke("three", { cwd: process.cwd() });
    // The CLI Agents' cancelled exit code, so refresh reads "cancelled", not a failure.
    expect(refused.code).toBe(143);
    expect(abort.signal.aborted).toBe(true);
    expect(budget.exhausted()).toBe("max-agent-calls");
    expect(base.prompts).toEqual(["one", "two"]);
    expect(budget.spent().calls).toBe(2);
  });

  it("refuses a call whose prompt would pass the token estimate, before it starts", async () => {
    const base = echoAgent("x".repeat(40)); // 10 estimated tokens back
    const budget = budgetedAgent(base.agent, { maxEstTokens: 30 }, new AbortController());

    await budget.agent.invoke("y".repeat(40), { cwd: process.cwd() }); // 10 in + 10 out = 20
    expect(budget.spent().estTokens).toBe(20);
    const refused = await budget.agent.invoke("z".repeat(44), { cwd: process.cwd() }); // 11 more would make 31
    expect(refused.code).toBe(143);
    expect(budget.exhausted()).toBe("max-est-tokens");
    expect(base.prompts).toHaveLength(1);
  });

  it("counts provider-reported usage in place of the estimate when the Agent gives it", async () => {
    const base = echoAgent("short", { inputTokens: 100, outputTokens: 50 });
    const budget = budgetedAgent(base.agent, {}, new AbortController());
    await budget.agent.invoke("p".repeat(40), { cwd: process.cwd() }); // estimated 10, reported 100
    expect(budget.spent().estTokens).toBe(150);
  });

  it("keeps refusing once a limit stopped the run, whatever the next prompt costs", async () => {
    const budget = budgetedAgent(echoAgent("ok").agent, { maxCalls: 1 }, new AbortController());
    await budget.agent.invoke("a", { cwd: process.cwd() });
    await budget.agent.invoke("b", { cwd: process.cwd() });
    expect((await budget.agent.invoke("", { cwd: process.cwd() })).code).toBe(143);
    expect(budget.exhausted()).toBe("max-agent-calls");
  });

  it("limits nothing it was not given", async () => {
    const base = echoAgent("ok");
    const budget = budgetedAgent(base.agent, {}, new AbortController());
    for (let i = 0; i < 20; i++) await budget.agent.invoke(`call ${i}`, { cwd: process.cwd() });
    expect(base.prompts).toHaveLength(20);
    expect(budget.exhausted()).toBeNull();
  });
});
