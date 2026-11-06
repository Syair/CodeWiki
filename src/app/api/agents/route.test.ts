import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { AgentStatus } from "@/lib/agents/detect";

const agentOps = vi.hoisted(() => ({
  detectAgents: vi.fn(),
  rescan: vi.fn(),
}));

vi.mock("@/lib/agents/detect-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/detect-cache")>()),
  detectAgents: agentOps.detectAgents,
  rescan: agentOps.rescan,
}));

const { GET } = await import("./route");

const get = (query = "") => new NextRequest(`http://localhost/api/agents${query}`);

const deepseek: AgentStatus = {
  id: "deepseek",
  name: "DeepSeek",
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
};

beforeEach(() => {
  vi.clearAllMocks();
  agentOps.detectAgents.mockReturnValue([deepseek]);
  agentOps.rescan.mockReturnValue([deepseek]);
});

afterEach(() => vi.unstubAllEnvs());

describe("GET /api/agents", () => {
  it("serializes API configuration without internal invocation details", async () => {
    const secret = "sk-deepseek-do-not-serialize";
    vi.stubEnv("DEEPSEEK_API_KEY", secret);

    const response = await GET(get());
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toEqual({
      agents: [expect.objectContaining({
        id: "deepseek",
        available: true,
        api: expect.objectContaining({ credentialEnv: "DEEPSEEK_API_KEY" }),
      })],
    });
    expect(body).not.toContain(secret);
    expect(body).not.toContain("invokeArgs");
  });

  it("uses a fresh rescan when requested", async () => {
    await GET(get("?rescan=1"));

    expect(agentOps.rescan).toHaveBeenCalledOnce();
    expect(agentOps.detectAgents).not.toHaveBeenCalled();
  });
});
