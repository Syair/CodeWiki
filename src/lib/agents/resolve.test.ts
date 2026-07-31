import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgent, type AgentStatus } from "./index";

const credential = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("./credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./credentials")>()),
  getDeepSeekCredential: credential.get,
}));

const status = (
  id: string,
  available: boolean,
  model?: AgentStatus["model"],
  effort?: AgentStatus["effort"],
): AgentStatus => ({
  id,
  name: id,
  transport: "cli",
  binary: id,
  available,
  path: available ? `/usr/bin/${id}` : null,
  version: null,
  invokeArgs: ["-p"],
  model,
  effort,
});

const CLAUDE_MODEL = {
  flag: ["--model"],
  spliceAt: 0,
  options: [
    { id: "opus", label: "Opus", efforts: ["low", "medium", "high"] },
    { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"] },
  ],
} as const;

const CLAUDE_EFFORT = {
  spliceAt: 0,
  options: [
    { id: "low", label: "Low", args: ["--effort", "low"] },
    { id: "medium", label: "Medium", args: ["--effort", "medium"] },
    { id: "high", label: "High", args: ["--effort", "high"] },
  ],
} as const;

const AGENTS = [status("claude", false), status("codex", true)];

afterEach(() => {
  credential.get.mockReset();
  vi.unstubAllEnvs();
});

describe("resolveAgent", () => {
  it("resolves a known, available id to an invokable agent", () => {
    const r = resolveAgent("codex", undefined, undefined, AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports an unknown id as unknown (callers map to not-found)", () => {
    expect(resolveAgent("nope", undefined, undefined, AGENTS)).toMatchObject({
      ok: false,
      reason: "unknown",
    });
  });

  it("reports a known-but-off-PATH id as unavailable (conflict)", () => {
    expect(resolveAgent("claude", undefined, undefined, AGENTS)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("defaults to the first available agent when no id is given", () => {
    const r = resolveAgent(undefined, undefined, undefined, AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports none-available when no id is given and nothing is on PATH", () => {
    expect(
      resolveAgent(undefined, undefined, undefined, [status("claude", false)]),
    ).toMatchObject({ ok: false, reason: "none-available" });
  });

  it("binds an allowlisted model to the resolved agent", () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    const r = resolveAgent("claude", "sonnet", undefined, agents);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.model).toBe("sonnet");
  });

  it("rejects a model that isn't in the agent's allowlist", () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    expect(resolveAgent("claude", "gpt-4", undefined, agents)).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });

  it("rejects a model for an agent that offers none", () => {
    const agents = [status("codex", true)];
    expect(resolveAgent("codex", "opus", undefined, agents)).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });

  it("binds an allowlisted effort to a pinned model", () => {
    const agents = [status("claude", true, CLAUDE_MODEL, CLAUDE_EFFORT)];
    const r = resolveAgent("claude", "sonnet", "medium", agents);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.effort).toBe("medium");
  });

  it("rejects effort without a pinned model or outside model support", () => {
    const agents = [status("claude", true, CLAUDE_MODEL, CLAUDE_EFFORT)];
    expect(resolveAgent("claude", undefined, "low", agents)).toMatchObject({
      ok: false,
      reason: "unknown-effort",
    });
    expect(resolveAgent("claude", "sonnet", "max", agents)).toMatchObject({
      ok: false,
      reason: "unknown-effort",
    });
  });

  it("resolves a configured API Agent to its provider default model", () => {
    credential.get.mockReturnValue({ apiKey: "test-key", source: "stored" });
    const deepseek: AgentStatus = {
      id: "deepseek",
      name: "DeepSeek API",
      transport: "api",
      binary: null,
      available: true,
      path: null,
      version: null,
      invokeArgs: [],
      api: {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com",
        credentialEnv: "DEEPSEEK_API_KEY",
        defaultModel: "deepseek-v4-flash",
        credentialSource: "environment",
      },
      model: {
        flag: [],
        spliceAt: 0,
        options: [
          {
            id: "deepseek-v4-flash",
            label: "DeepSeek-V4-Flash",
            efforts: ["high", "max"],
          },
        ],
      },
    };

    const resolved = resolveAgent("deepseek", undefined, "high", [deepseek]);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.agent.model).toBe("deepseek-v4-flash");
      expect(resolved.agent.effort).toBe("high");
    }
  });
});
