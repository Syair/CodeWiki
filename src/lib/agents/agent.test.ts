import { describe, expect, it } from "vitest";
import {
  createCliAgent,
  createFakeAgent,
  repositoryAccessPreamble,
} from "./agent";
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
      "toolChannel",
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
    // CLI telemetry reports only what is observable — transport, terminal
    // reason, and sizes. Rounds/tool internals stay absent, never fabricated.
    expect(r.invocation).toEqual({
      transport: "cli",
      terminalReason: "completed",
      requestChars: "hello stdin".length,
      responseChars: "got:hello stdin".length,
    });
  });

  it("prepends the advisory repository-access preamble — the CLI transport cannot hard-enforce", async () => {
    // The enforcement gap is deliberate and documented (RepositoryAccessPolicy):
    // a CLI owns its own filesystem tools, so `none`/`scoped` reach it only as
    // prompt text. This test pins that the preamble is all a CLI receives.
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
    const r = await agent.invoke("merge these", {
      repositoryAccess: { mode: "none" },
    });
    expect(r.stdout).toMatch(/^got:Repository access policy: none\./);
    expect(r.stdout).toContain("Do not read repository files");
    expect(r.stdout).toMatch(/merge these$/);
  });
});

describe("repositoryAccessPreamble", () => {
  it("returns null for full or omitted policies so prompts stay byte-identical", () => {
    expect(repositoryAccessPreamble(undefined)).toBeNull();
    expect(repositoryAccessPreamble({ mode: "full" })).toBeNull();
  });

  it("instructs a self-contained run under none", () => {
    const p = repositoryAccessPreamble({ mode: "none" });
    expect(p).toContain("Repository access policy: none.");
    expect(p).toContain("answer only from the prompt content");
  });

  it("lists the allowlist under scoped", () => {
    const p = repositoryAccessPreamble({
      mode: "scoped",
      paths: ["src/a.ts", "src/auth"],
    });
    expect(p).toContain("Repository access policy: scoped.");
    expect(p).toContain("- src/a.ts");
    expect(p).toContain("- src/auth");
    expect(p).toContain("Do not read repository files outside this list.");
  });
});
