import { afterEach, describe, expect, it, vi } from "vitest";
import { agentResolutionOutcome, resolveAgent } from "./resolve";

/** Every resolution needs a pool; these tests are about the choice, not the cap. */
const POLICY = { capacityKey: "resolve-test" };
import type { AgentStatus } from "./detect";

const credential = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/credentials/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/credentials/store")>()),
  getProviderCredential: credential.get,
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

const DEEPSEEK: AgentStatus = {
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
    providerName: "DeepSeek",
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

afterEach(() => {
  credential.get.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("resolveAgent", () => {
  it("resolves a known, available id to an invokable agent", async () => {
    const r = await resolveAgent({ agentId: "codex", detected: AGENTS, policy: POLICY });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports an unknown id as unknown (callers map to not-found)", async () => {
    expect(await resolveAgent({ agentId: "nope", detected: AGENTS, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unknown",
    });
  });

  it("reports a known-but-off-PATH id as unavailable (conflict)", async () => {
    expect(await resolveAgent({ agentId: "claude", detected: AGENTS, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("defaults to the first available agent when no id is given", async () => {
    const r = await resolveAgent({ detected: AGENTS, policy: POLICY });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports none-available when no id is given and nothing is on PATH", async () => {
    expect(
      await resolveAgent({ detected: [status("claude", false)], policy: POLICY }),
    ).toMatchObject({ ok: false, reason: "none-available" });
  });

  it("binds an allowlisted model to the resolved agent", async () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    const r = await resolveAgent({ agentId: "claude", model: "sonnet", detected: agents, policy: POLICY });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.model).toBe("sonnet");
  });

  it("rejects a model that isn't in the agent's allowlist", async () => {
    const agents = [status("claude", true, CLAUDE_MODEL)];
    expect(await resolveAgent({ agentId: "claude", model: "gpt-4", detected: agents, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });

  it("rejects a model for an agent that offers none", async () => {
    const agents = [status("codex", true)];
    expect(await resolveAgent({ agentId: "codex", model: "opus", detected: agents, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unknown-model",
    });
  });

  it("binds an allowlisted effort to a pinned model", async () => {
    const agents = [status("claude", true, CLAUDE_MODEL, CLAUDE_EFFORT)];
    const r = await resolveAgent({ agentId: "claude", model: "sonnet", effort: "medium", detected: agents, policy: POLICY });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.effort).toBe("medium");
  });

  it("rejects effort without a pinned model or outside model support", async () => {
    const agents = [status("claude", true, CLAUDE_MODEL, CLAUDE_EFFORT)];
    expect(await resolveAgent({ agentId: "claude", effort: "low", detected: agents, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unknown-effort",
    });
    expect(await resolveAgent({ agentId: "claude", model: "sonnet", effort: "max", detected: agents, policy: POLICY })).toMatchObject({
      ok: false,
      reason: "unknown-effort",
    });
  });

  it("resolves a configured API Agent to its provider default model", async () => {
    credential.get.mockReturnValue({ apiKey: "test-key", source: "stored" });

    const resolved = await resolveAgent({ agentId: "deepseek", effort: "high", detected: [DEEPSEEK], policy: POLICY });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.agent.model).toBe("deepseek-v4-flash");
      expect(resolved.agent.effort).toBe("high");
      expect(resolved.agent.runtimePolicy?.roundAttempts).toBe(3);
    }

    // Ask routing's one request per round reaches the native runtime (ADR-0069).
    const routed = await resolveAgent({
      agentId: "deepseek",
      detected: [DEEPSEEK],
      policy: POLICY,
      runtimePolicy: { roundAttempts: 1 },
    });
    expect(routed.ok && routed.agent.runtimePolicy?.roundAttempts).toBe(1);
  });

  // The only path `pnpm bench --tools` reaches an Agent through (COD-211):
  // dropped here, a symbols arm would run the baseline tools while its
  // treatment still said symbols, an unlabelled A/A.
  it("passes the repository tool set through to the tools an API Agent declares", async () => {
    credential.get.mockReturnValue({ apiKey: "test-key", source: "stored" });
    const declared = async (repositoryTools?: "baseline" | "symbols") => {
      let body: { tools?: { function: { name: string } }[] } = {};
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          body = JSON.parse(String(init?.body)) as typeof body;
          return new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }),
      );
      const resolved = await resolveAgent({
        agentId: "deepseek",
        detected: [DEEPSEEK],
        policy: POLICY,
        ...(repositoryTools ? { repositoryTools } : {}),
      });
      if (!resolved.ok) throw new Error(resolved.message);
      await resolved.agent.invoke("p", { cwd: "/repo" });
      return (body.tools ?? []).map((tool) => tool.function.name);
    };

    const symbolTools = ["find_symbol", "read_symbol", "find_references"];
    expect(await declared("symbols")).toEqual(expect.arrayContaining(symbolTools));
    for (const omitted of [await declared(), await declared("baseline")]) {
      expect(omitted).toEqual(["list_files", "search_text", "read_file"]);
    }
  });
});

describe("agentResolutionOutcome", () => {
  // One class per refusal, so a bad model choice is the caller's bad request
  // on every route (outline and refresh alike), and an Agent that cannot run
  // here is a conflict, not a missing thing.
  it.each([
    ["unknown", "not-found"],
    ["unknown-model", "bad-request"],
    ["unknown-effort", "bad-request"],
    ["unavailable", "conflict"],
    ["none-available", "conflict"],
  ] as const)("classifies %s as %s", (reason, outcome) => {
    expect(agentResolutionOutcome(reason)).toBe(outcome);
  });
});
