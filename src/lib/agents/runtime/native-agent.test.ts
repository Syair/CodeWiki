import { describe, expect, it, vi } from "vitest";

import type { AgentToolDefinition, AgentTraceEvent } from "../agent";
import { createNativeAgent, type NativeAgentSpec } from "./native-agent";
import { DEFAULT_RUNTIME_POLICY, resolveRuntimePolicy } from "./policy";
import { answer, callTools, createScriptedModel, type ScriptedTurn } from "@/test/agents";
import { observeRepositoryToolCall } from "../repository-tools";

const READ_FILE: AgentToolDefinition = {
  type: "function",
  function: { name: "read_file", description: "read", parameters: { type: "object" } },
};

function agentWith(
  turns: readonly ScriptedTurn[],
  over: Partial<NativeAgentSpec> = {},
  execute = vi.fn<(name: string, args: string) => Promise<string>>(async () => '{"ok":true,"window":{"path":"src/a.ts","startLine":1,"endLine":2}}'),
) {
  const model = createScriptedModel(turns);
  const sleep = vi.fn(async () => {});
  const agent = createNativeAgent({
    id: "native-test",
    adapter: model,
    repositoryTools: {
      definitions: [READ_FILE],
      createExecutor: () => ({ execute }),
      observe: observeRepositoryToolCall,
    },
    sleep,
    ...over,
  });
  return { agent, model, execute, sleep };
}

const read = (id: string, path = "src/a.ts") => ({
  id,
  name: "read_file",
  arguments: JSON.stringify({ path }),
});

describe("createNativeAgent (COD-206)", () => {
  it("completes, streaming the answer and summing usage", async () => {
    const { agent } = agentWith([answer("done", { inputTokens: 5, outputTokens: 2 })]);
    const chunks: string[] = [];

    const result = await agent.invoke("p", { cwd: process.cwd(), onChunk: (c) => chunks.push(c) });

    expect(result).toMatchObject({ code: 0, stdout: "done", usage: { inputTokens: 5, outputTokens: 2 } });
    expect(result.invocation).toMatchObject({ transport: "api", terminalReason: "completed", apiRounds: 1 });
    expect(chunks).toEqual(["done"]);
  });

  it("dispatches several tools in one turn and replays the turn", async () => {
    const { agent, model, execute } = agentWith([
      { ...callTools(read("c1"), read("c2", "src/b.ts")), providerState: { opaque: 1 } },
      answer("grounded"),
    ]);

    const result = await agent.invoke("p", { cwd: process.cwd() });

    expect(result.stdout).toBe("grounded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.invocation?.toolCalls).toEqual({ read_file: 2 });
    const second = model.requests[1].messages;
    expect(second).toContainEqual({
      role: "assistant",
      content: null,
      toolCalls: [read("c1"), read("c2", "src/b.ts")],
      providerState: { opaque: 1 },
    });
    expect(second.filter((m) => m.role === "tool").map((m) => (m.role === "tool" ? m.callId : ""))).toEqual(["c1", "c2"]);
  });

  it("retries a transient turn under the policy's backoff, then succeeds", async () => {
    const events: AgentTraceEvent[] = [];
    const { agent, sleep } = agentWith(
      [
        { kind: "transient", cause: "rate-limit", message: "busy" },
        { kind: "transient", cause: "network", message: "down" },
        answer("ok"),
      ],
      { policy: { retryBackoffMs: [5, 9] } },
    );

    const result = await agent.invoke("p", { cwd: process.cwd(), onTraceEvent: (e) => events.push(e) });

    expect(result.stdout).toBe("ok");
    expect(result.invocation).toMatchObject({ retries: 2, apiRounds: 1 });
    expect(sleep.mock.calls).toEqual([[5], [9]]);
    expect(events.filter((e) => e.kind === "retry").map((e) => (e.kind === "retry" ? e.cause : ""))).toEqual([
      "rate-limit",
      "network",
    ]);
  });

  it("reports a transient cause that outlasts its attempts", async () => {
    const { agent, model } = agentWith(
      Array(2).fill({ kind: "transient", cause: "malformed-body", message: "Scripted returned invalid JSON." }),
      { policy: { roundAttempts: 2 } },
    );

    const result = await agent.invoke("p", { cwd: process.cwd() });

    expect(model.requests).toHaveLength(2);
    expect(result).toMatchObject({ code: 1, stderr: "Scripted returned invalid JSON." });
    expect(result.invocation).toMatchObject({
      terminalReason: "malformed-response",
      transientCause: "malformed-body",
    });
  });

  it("fails on a malformed tool call where it occurs, after the calls before it", async () => {
    const { agent, execute } = agentWith([callTools(read("c1"), null)]);

    const result = await agent.invoke("p", { cwd: process.cwd() });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ code: 1, stderr: "Scripted returned a malformed function call." });
    expect(result.invocation?.terminalReason).toBe("malformed-response");
  });

  it("ends the tool budget with a no-tools round, under the policy's limit", async () => {
    const { agent, model } = agentWith(
      [callTools(read("c1")), callTools(read("c2")), answer("from evidence")],
      { policy: { maxToolRounds: 2 } },
    );

    const result = await agent.invoke("p", { cwd: process.cwd() });

    expect(result.stdout).toBe("from evidence");
    expect(model.requests.map((r) => r.toolChoice)).toEqual(["auto", "auto", "none"]);
    expect(model.requests[2].messages.at(-1)).toMatchObject({ role: "user" });
  });

  it("fails as budget-exhausted when the no-tools round still calls a tool", async () => {
    const { agent } = agentWith([callTools(read("c1")), callTools(read("c2"))], { policy: { maxToolRounds: 1 } });

    const result = await agent.invoke("p", { cwd: process.cwd() });

    expect(result.invocation?.terminalReason).toBe("tool-budget-exhausted");
    expect(result.stderr).toBe(
      "Scripted exhausted the 1-round repository tool budget without a final answer.",
    );
  });

  it("maps cancellation to exit 143, before and during the loop", async () => {
    const before = new AbortController();
    before.abort();
    const { agent: idle, model: untouched } = agentWith([answer("never")]);
    expect(await idle.invoke("p", { cwd: process.cwd(), signal: before.signal })).toMatchObject({ code: 143 });
    expect(untouched.requests).toHaveLength(0);

    const during = new AbortController();
    const { agent } = agentWith([callTools(read("c1")), answer("never")], {}, vi.fn(async () => {
      during.abort();
      return '{"ok":true}';
    }));
    const result = await agent.invoke("p", { cwd: process.cwd(), signal: during.signal });
    expect(result).toMatchObject({ code: 143, invocation: { terminalReason: "cancelled" } });
  });

  it("declares no tools under a none policy and refuses a tool call", async () => {
    const { agent, model, execute } = agentWith([callTools(read("c1"))]);

    const result = await agent.invoke("p", { cwd: process.cwd(), repositoryAccess: { mode: "none" } });

    expect(model.requests[0].tools).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(result.invocation?.terminalReason).toBe("policy-violation");
  });

  it("states the policy it runs under", () => {
    expect(agentWith([]).agent.runtimePolicy).toEqual(DEFAULT_RUNTIME_POLICY);
    expect(agentWith([], { policy: { maxToolRounds: 3 } }).agent.runtimePolicy.maxToolRounds).toBe(3);
  });
});

describe("resolveRuntimePolicy", () => {
  it("is the frozen baseline by default", () => {
    expect(resolveRuntimePolicy()).toEqual({
      maxToolRounds: 24,
      roundAttempts: 3,
      retryBackoffMs: [250, 750],
      maxOutputTokens: 64_000,
    });
  });

  it("clamps overrides to values the loop can run", () => {
    expect(
      resolveRuntimePolicy({ maxToolRounds: -1, roundAttempts: 0, retryBackoffMs: [Number.NaN], maxOutputTokens: 0.5 }),
    ).toEqual({ maxToolRounds: 0, roundAttempts: 1, retryBackoffMs: [250, 750], maxOutputTokens: 1 });
  });
});
