import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const credential = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/credentials/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/credentials/store")>()),
  getProviderCredential: credential.get,
}));
// Real detection, of the API Agents only: probing the machine's CLIs is beside the point.
vi.mock("./detect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./detect")>();
  return { ...actual, detect: () => actual.detect("api") };
});

const { testModelEndpoint } = await import("./test-endpoint");
// What Workspace Ask calls directly, unmocked.
const { detect: detectDirectly } = await vi.importActual<typeof import("./detect")>("./detect");
const { detectAgents, invalidateAgentCache, rescan } = await import("./detect-cache");
const { resolveAgent } = await import("./resolve");

const STUB = { baseUrl: "http://127.0.0.1:4599", apiKey: "codewiki-e2e-fake" };
const POLICY = { capacityKey: "test-endpoint" };

let stateDir: string;
const endpoints = (value: unknown) => writeFile(join(stateDir, "test-model-endpoints.json"), JSON.stringify(value));
const deepseek = async () => (await detectAgents()).find(({ id }) => id === "deepseek")!;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "codewiki-test-endpoint-"));
  // What `next dev` defines, and what the Playwright launcher sets.
  vi.stubGlobal("__CODEWIKI_TEST_ENDPOINTS__", true);
  vi.stubEnv("CODEWIKI_E2E", "1");
  vi.stubEnv("CODEWIKI_TEST_STATE_DIR", stateDir);
  vi.stubEnv("NODE_ENV", "development");
  credential.get.mockResolvedValue(null);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  credential.get.mockReset();
  invalidateAgentCache();
  await rm(stateDir, { recursive: true, force: true });
});

describe("the e2e profile's model endpoint (COD-312)", () => {
  it("is read from the test state directory of the e2e development server", async () => {
    await endpoints({ deepseek: STUB });
    expect(await testModelEndpoint("deepseek")).toEqual(STUB);
  });

  it.each([
    ["a build, which defines the flag false", () => vi.stubGlobal("__CODEWIKI_TEST_ENDPOINTS__", false)],
    ["a runner without the define", () => vi.stubGlobal("__CODEWIKI_TEST_ENDPOINTS__", undefined)],
    ["a server Playwright did not launch", () => vi.stubEnv("CODEWIKI_E2E", undefined)],
    ["a server outside a test state directory", () => vi.stubEnv("CODEWIKI_TEST_STATE_DIR", undefined)],
    ["a production server", () => vi.stubEnv("NODE_ENV", "production")],
  ])("is ignored by %s", async (_name, arrange) => {
    await endpoints({ deepseek: STUB });
    arrange();
    expect(await testModelEndpoint("deepseek")).toBeNull();
  });

  it("is ignored without the file, and refuses a state directory that is not fully qualified", async () => {
    expect(await testModelEndpoint("deepseek")).toBeNull();
    vi.stubEnv("CODEWIKI_TEST_STATE_DIR", "relative-state");
    await expect(testModelEndpoint("deepseek")).rejects.toThrow(/CODEWIKI_TEST_STATE_DIR must be/);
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

  it("makes the API Agent available on first detection and on rescan without reading a credential", async () => {
    await endpoints({ deepseek: STUB });
    expect(await deepseek()).toMatchObject({ available: true, api: { credentialSource: "stored" } });
    expect((await rescan()).find(({ id }) => id === "deepseek")).toMatchObject({ available: true });
    expect(credential.get).not.toHaveBeenCalled();
  });

  it("sends the Agent's requests to the stub with the fake key, without reading a credential", async () => {
    await endpoints({ deepseek: STUB });
    const posts: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      posts.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] });
    }));
    const resolved = await resolveAgent({ agentId: "deepseek", policy: POLICY });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.agent.invoke("Fixture", { cwd: stateDir, repositoryAccess: { mode: "none" } });
    expect(posts).toEqual([{ url: "http://127.0.0.1:4599/chat/completions", authorization: "Bearer codewiki-e2e-fake" }]);
    expect(credential.get).not.toHaveBeenCalled();
  });

  it("follows no redirect from the stub, even on an unbudgeted request", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(307, { Location: "/elsewhere" }).end();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      await endpoints({ deepseek: { ...STUB, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } });
      const resolved = await resolveAgent({ agentId: "deepseek", policy: POLICY });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const result = await resolved.agent.invoke("Fixture", { cwd: stateDir, repositoryAccess: { mode: "none" } });
      expect(result.code).not.toBe(0);
      expect(requests).toEqual(["POST /chat/completions"]);
    } finally {
      server.close();
    }
  });

  it("shows a configured credential again once the stub is gone, without a rescan", async () => {
    credential.get.mockResolvedValue({ apiKey: "configured", source: "environment" });
    await endpoints({ deepseek: STUB });
    expect(await deepseek()).toMatchObject({ available: true, api: { credentialSource: "stored" } });
    expect(credential.get).not.toHaveBeenCalled();
    await rm(join(stateDir, "test-model-endpoints.json"));
    expect(await deepseek()).toMatchObject({ available: true, api: { credentialSource: "environment" } });
  });

  it("gives Workspace Ask's direct detection the status the cached detection gives", async () => {
    await endpoints({ deepseek: STUB });
    const direct = (await detectDirectly("api")).find(({ id }) => id === "deepseek");
    expect(direct).toMatchObject({ available: true, api: { credentialSource: "stored" } });
    expect(direct).toEqual(await deepseek());
    await rm(join(stateDir, "test-model-endpoints.json"));
    expect((await detectDirectly("api")).find(({ id }) => id === "deepseek")).toEqual(await deepseek());
    expect(credential.get).toHaveBeenCalled();
  });

  it("leaves detection and resolution as they were once the stub is gone", async () => {
    await endpoints({ deepseek: STUB });
    expect((await deepseek()).available).toBe(true);
    await rm(join(stateDir, "test-model-endpoints.json"));
    expect((await deepseek()).available).toBe(false);
    expect(await resolveAgent({ agentId: "deepseek", policy: POLICY })).toMatchObject({ ok: false, reason: "unavailable" });
  });
});
