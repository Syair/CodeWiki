import { describe, expect, it } from "vitest";
import { resolveAgent, type AgentStatus } from "./index";

const status = (
  id: string,
  available: boolean,
  model?: AgentStatus["model"],
): AgentStatus => ({
  id,
  name: id,
  binary: id,
  available,
  path: available ? `/usr/bin/${id}` : null,
  version: null,
  invokeArgs: ["-p"],
  model,
});

const CLAUDE_MODEL = {
  flag: ["--model"],
  spliceAt: 0,
  options: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
  ],
} as const;

const AGENTS = [status("claude", false), status("codex", true)];

describe("resolveAgent", () => {
  it("resolves a known, available id to an invokable agent", () => {
    const r = resolveAgent("codex", undefined, AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports an unknown id as unknown (callers map to not-found)", () => {
    expect(resolveAgent("nope", undefined, AGENTS)).toMatchObject({
      ok: false,
      reason: "unknown",
    });
  });

  it("reports a known-but-off-PATH id as unavailable (conflict)", () => {
    expect(resolveAgent("claude", undefined, AGENTS)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("defaults to the first available agent when no id is given", () => {
    const r = resolveAgent(undefined, undefined, AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports none-available when no id is given and nothing is on PATH", () => {
    expect(
      resolveAgent(undefined, undefined, [status("claude", false)]),
    ).toMatchObject({ ok: false, reason: "none-available" });
  });

  it("binds an allowlisted model to the resolved agent", () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    const r = resolveAgent("claude", "sonnet", agents);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.model).toBe("sonnet");
  });

  it("rejects a model that isn't in the agent's allowlist", () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    expect(resolveAgent("claude", "gpt-4", agents)).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });

  it("rejects a model for an agent that offers none", () => {
    const agents = [status("codex", true)];
    expect(resolveAgent("codex", "opus", agents)).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });
});
