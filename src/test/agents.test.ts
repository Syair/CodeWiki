import { describe, expect, it } from "vitest";

import { createFakeAgent } from "./agents";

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
    expect((await agent.invoke("p1", { cwd: process.cwd() })).stdout).toBe("one");
    expect((await agent.invoke("p2", { cwd: process.cwd() })).stdout).toBe("two");
    await expect(agent.invoke("p3", { cwd: process.cwd() })).rejects.toThrow(/no scripted response/);
  });

  it("supports a function responder keyed on prompt and call index", async () => {
    const agent = createFakeAgent({
      respond: (prompt, i) => `${i}:${prompt}`,
    });
    expect((await agent.invoke("x", { cwd: process.cwd() })).stdout).toBe("0:x");
    expect((await agent.invoke("y", { cwd: process.cwd() })).stdout).toBe("1:y");
  });

  it("reuses a single object response and fills in defaults", async () => {
    const agent = createFakeAgent({ respond: { code: 2, stderr: "boom" } });
    const r1 = await agent.invoke("a", { cwd: process.cwd() });
    const r2 = await agent.invoke("b", { cwd: process.cwd() });
    expect(r1).toEqual({ stdout: "", stderr: "boom", code: 2 });
    expect(r2).toEqual({ stdout: "", stderr: "boom", code: 2 });
  });

  it("streams stdout to onChunk", async () => {
    const agent = createFakeAgent({ respond: "streamed output" });
    const chunks: string[] = [];
    await agent.invoke("p", { cwd: process.cwd(), onChunk: (c) => chunks.push(c) });
    expect(chunks.join("")).toBe("streamed output");
  });

  it("maps an already-aborted signal to exit code 143", async () => {
    const agent = createFakeAgent({ respond: "ignored" });
    const controller = new AbortController();
    controller.abort();
    const r = await agent.invoke("p", { cwd: process.cwd(), signal: controller.signal });
    expect(r.code).toBe(143);
  });

  it("supports the abort-from-onChunk cancel pattern", async () => {
    const agent = createFakeAgent({ respond: "partial" });
    const controller = new AbortController();
    const r = await agent.invoke("p", {
      cwd: process.cwd(),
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
