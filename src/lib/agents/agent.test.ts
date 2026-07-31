import { describe, expect, it } from "vitest";
import { createCliAgent, createFakeAgent } from "./agent";
import type { AgentStatus } from "./detect";

describe("createFakeAgent", () => {
  it("records every call (prompt + opts) and returns the scripted result", async () => {
    const agent = createFakeAgent({ respond: "hello" });
    const r = await agent.invoke("a prompt", { cwd: "/tmp/x" });
    expect(r).toEqual({ stdout: "hello", stderr: "", code: 0 });
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt).toBe("a prompt");
    expect(agent.calls[0].opts.cwd).toBe("/tmp/x");
  });

  it("consumes an array of responses FIFO, then throws when exhausted", async () => {
    const agent = createFakeAgent({ respond: ["one", "two"] });
    expect((await agent.invoke("p1")).stdout).toBe("one");
    expect((await agent.invoke("p2")).stdout).toBe("two");
    await expect(agent.invoke("p3")).rejects.toThrow(/no scripted response/);
  });

  it("supports a function responder keyed on prompt and call index", async () => {
    const agent = createFakeAgent({
      respond: (prompt, i) => `${i}:${prompt}`,
    });
    expect((await agent.invoke("x")).stdout).toBe("0:x");
    expect((await agent.invoke("y")).stdout).toBe("1:y");
  });

  it("reuses a single object response and fills in defaults", async () => {
    const agent = createFakeAgent({ respond: { code: 2, stderr: "boom" } });
    const r1 = await agent.invoke("a");
    const r2 = await agent.invoke("b");
    expect(r1).toEqual({ stdout: "", stderr: "boom", code: 2 });
    expect(r2).toEqual({ stdout: "", stderr: "boom", code: 2 });
  });

  it("streams stdout to onChunk", async () => {
    const agent = createFakeAgent({ respond: "streamed output" });
    const chunks: string[] = [];
    await agent.invoke("p", { onChunk: (c) => chunks.push(c) });
    expect(chunks.join("")).toBe("streamed output");
  });

  it("maps an already-aborted signal to exit code 143", async () => {
    const agent = createFakeAgent({ respond: "ignored" });
    const controller = new AbortController();
    controller.abort();
    const r = await agent.invoke("p", { signal: controller.signal });
    expect(r.code).toBe(143);
  });

  it("supports the abort-from-onChunk cancel pattern", async () => {
    const agent = createFakeAgent({ respond: "partial" });
    const controller = new AbortController();
    const r = await agent.invoke("p", {
      signal: controller.signal,
      onChunk: () => controller.abort(),
    });
    expect(r.stdout).toBe("partial");
    expect(r.code).toBe(143);
  });

  it("exposes id/version with defaults and overrides", () => {
    expect(createFakeAgent({ respond: "" }).id).toBe("fake");
    const custom = createFakeAgent({ id: "codex", version: null, respond: "" });
    expect(custom.id).toBe("codex");
    expect(custom.version).toBeNull();
  });
});

describe("createCliAgent", () => {
  it("throws if the agent is not available", () => {
    const status: AgentStatus = {
      id: "ghost",
      name: "Ghost",
      transport: "cli",
      binary: "ghost",
      available: false,
      path: null,
      version: null,
      invokeArgs: [],
    };
    expect(() => createCliAgent(status)).toThrow(/not available/);
  });

  it("exposes only invocation identity from the status", () => {
    const status: AgentStatus = {
      id: "claude",
      name: "Claude",
      transport: "cli",
      binary: "claude",
      available: true,
      path: "/usr/bin/claude",
      version: "1.2.3",
      invokeArgs: ["-p"],
    };
    const agent = createCliAgent(status);
    expect(agent.id).toBe("claude");
    expect(agent.version).toBe("1.2.3");
    // Unbound model defaults to null.
    expect(agent.model).toBeNull();
    expect(agent.effort).toBeNull();
    // The port hides detection internals but exposes the bound run identity.
    expect(Object.keys(agent)).toEqual([
      "id",
      "version",
      "model",
      "effort",
      "invoke",
    ]);
  });

  it("spawns a real process and pipes the prompt over stdin", async () => {
    // Use node itself as a stand-in CLI: read stdin, echo it back prefixed.
    const status: AgentStatus = {
      id: "node-echo",
      name: "node",
      transport: "cli",
      binary: "node",
      available: true,
      path: process.execPath,
      version: "0.0.0",
      invokeArgs: [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('got:'+d))",
      ],
    };
    const agent = createCliAgent(status);
    const r = await agent.invoke("hello stdin");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("got:hello stdin");
  });
});
