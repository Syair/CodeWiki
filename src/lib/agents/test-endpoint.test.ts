import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "./detect";

const credential = vi.hoisted(() => ({ get: vi.fn() }));
const detect = vi.hoisted(() => vi.fn());

vi.mock("@/lib/credentials/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/credentials/store")>()),
  getProviderCredential: credential.get,
}));
vi.mock("./detect", () => ({ detect }));

const { testModelEndpoint } = await import("./test-endpoint");
const { detectAgents, invalidateAgentCache } = await import("./detect-cache");
const { resolveAgent } = await import("./resolve");

const DEEPSEEK: AgentStatus = {
  id: "deepseek",
  name: "DeepSeek API",
  transport: "api",
  binary: null,
  available: false,
  path: null,
  version: null,
  invokeArgs: [],
  api: {
    provider: "deepseek",
    providerName: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    credentialEnv: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-v4-flash",
    credentialSource: null,
  },
  model: { flag: [], spliceAt: 0, options: [{ id: "deepseek-v4-flash", label: "DeepSeek-V4-Flash", efforts: ["high"] }] },
};

const STUB = { baseUrl: "http://127.0.0.1:4599", apiKey: "codewiki-e2e-fake" };

let stateDir: string;
const endpoints = (value: unknown) => writeFile(join(stateDir, "test-model-endpoints.json"), JSON.stringify(value));

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "codewiki-test-endpoint-"));
  vi.stubEnv("CODEWIKI_TEST_STATE_DIR", stateDir);
  vi.stubEnv("NODE_ENV", "development");
  detect.mockResolvedValue([DEEPSEEK]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  credential.get.mockReset();
  detect.mockReset();
  invalidateAgentCache();
  await rm(stateDir, { recursive: true, force: true });
});

describe("the e2e profile's model endpoint (COD-312)", () => {
  it("is read from the test state directory of a development server", async () => {
    await endpoints({ deepseek: STUB });
    expect(await testModelEndpoint("deepseek")).toEqual(STUB);
  });

  it("is ignored by a production build, outside a test state directory, or without the file", async () => {
    expect(await testModelEndpoint("deepseek")).toBeNull();
    await endpoints({ deepseek: STUB });
    vi.stubEnv("NODE_ENV", "production");
    expect(await testModelEndpoint("deepseek")).toBeNull();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CODEWIKI_TEST_STATE_DIR", undefined);
    expect(await testModelEndpoint("deepseek")).toBeNull();
  });

  it.each([
    ["a remote endpoint", { ...STUB, baseUrl: "http://api.deepseek.com" }],
    ["an encrypted endpoint", { ...STUB, baseUrl: "https://127.0.0.1:4599" }],
    ["a key a provider could have issued", { ...STUB, apiKey: "sk-0123456789" }],
    ["a malformed entry", { baseUrl: 1 }],
  ])("refuses %s", async (_name, entry) => {
    await endpoints({ deepseek: entry });
    expect(await testModelEndpoint("deepseek")).toBeNull();
  });

  it("makes the API Agent available, and sends its requests to the stub without reading a credential", async () => {
    await endpoints({ deepseek: STUB });
    const [status] = await detectAgents();
    expect(status).toMatchObject({ id: "deepseek", available: true, api: { credentialSource: "stored" } });

    const posts: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      posts.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] });
    }));
    const resolved = await resolveAgent({ agentId: "deepseek", policy: { capacityKey: "test-endpoint" } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.agent.invoke("Fixture", { cwd: stateDir, repositoryAccess: { mode: "none" } });
    expect(posts).toEqual([{ url: "http://127.0.0.1:4599/chat/completions", authorization: "Bearer codewiki-e2e-fake" }]);
    expect(credential.get).not.toHaveBeenCalled();
  });

  it("leaves detection and resolution as they were once the stub is gone", async () => {
    await endpoints({ deepseek: STUB });
    expect((await detectAgents())[0]!.available).toBe(true);
    await rm(join(stateDir, "test-model-endpoints.json"));
    credential.get.mockResolvedValue(null);
    expect((await detectAgents())[0]!.available).toBe(false);
    expect(await resolveAgent({ agentId: "deepseek", policy: { capacityKey: "test-endpoint" } })).toMatchObject({
      ok: false, reason: "unavailable",
    });
  });
});
