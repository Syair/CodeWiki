import { describe, it, expect } from "vitest";
import { meteredAgent, type AgentCall } from "./metered";
import { createFakeAgent } from "@/test/agents";

describe("meteredAgent", () => {
  it("returns the underlying result untouched", async () => {
    const base = createFakeAgent({ respond: { stdout: "hello", stderr: "", code: 0 } });
    const metered = meteredAgent(base, () => {});
    const res = await metered.invoke("prompt", { cwd: process.cwd() });
    expect(res).toEqual({ stdout: "hello", stderr: "", code: 0 });
  });

  it("reports each call's prompt, output, and exit code", async () => {
    const base = createFakeAgent({
      respond: [
        { stdout: "out-1", code: 0 },
        { stdout: "out-2", code: 1 },
      ],
    });
    const calls: AgentCall[] = [];
    const metered = meteredAgent(base, (c) => calls.push(c));

    await metered.invoke("prompt-1", { cwd: process.cwd() });
    await metered.invoke("prompt-2", { cwd: process.cwd() });

    expect(calls).toEqual([
      { prompt: "prompt-1", output: "out-1", code: 0, durationMs: expect.any(Number) },
      { prompt: "prompt-2", output: "out-2", code: 1, durationMs: expect.any(Number) },
    ]);
  });

  it("carries attribution labels and adapter telemetry through to the sink", async () => {
    const base = createFakeAgent({
      respond: {
        stdout: "ok",
        invocation: { transport: "api", terminalReason: "completed", apiRounds: 2 },
      },
    });
    const calls: AgentCall[] = [];
    const metered = meteredAgent(base, (c) => calls.push(c));

    await metered.invoke("p", { cwd: process.cwd(), attribution: { stage: "scout", unit: "area:auth" } });

    expect(calls[0].attribution).toEqual({ stage: "scout", unit: "area:auth" });
    expect(calls[0].invocation).toEqual({
      transport: "api",
      terminalReason: "completed",
      apiRounds: 2,
    });
  });

  it("preserves id/version/model and forwards invoke options (streaming)", async () => {
    const base = createFakeAgent({ id: "claude", version: "9", respond: "streamed" });
    const metered = meteredAgent(base, () => {});
    expect(metered.id).toBe("claude");
    expect(metered.version).toBe("9");
    expect(metered.model).toBe(base.model);

    const chunks: string[] = [];
    await metered.invoke("p", { cwd: process.cwd(), onChunk: (c) => chunks.push(c) });
    expect(chunks).toEqual(["streamed"]); // onChunk forwarded to the real agent
  });

  it("never lets a throwing sink break the run", async () => {
    const base = createFakeAgent({ respond: "ok" });
    const metered = meteredAgent(base, () => {
      throw new Error("sink blew up");
    });
    const res = await metered.invoke("p", { cwd: process.cwd() });
    expect(res.stdout).toBe("ok");
  });
});

describe("agentIdentity (COD-206)", () => {
  it("lets a wrapper keep the native runtime's policy", async () => {
    const { createNativeAgent } = await import("./runtime/native-agent");
    const { createScriptedModel } = await import("@/test/agents");
    const { repositoryToolSet } = await import("./repository-tools");
    const native = createNativeAgent({
      id: "native",
      adapter: createScriptedModel([]),
      repositoryTools: { ...repositoryToolSet(), createExecutor: () => ({ execute: async () => "{}" }) },
      policy: { maxToolRounds: 7 },
    });

    const wrapped = meteredAgent(native, () => {});

    expect(wrapped.runtimePolicy?.maxToolRounds).toBe(7);
    expect(meteredAgent(createFakeAgent({ respond: "x" }), () => {})).not.toHaveProperty("runtimePolicy");
  });
});
