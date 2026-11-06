import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";

/**
 * The route over the real credential store, in a throwaway home: the user's
 * own secrets are never read or written. Agent detection is the one stub — a
 * real one probes the CLIs on PATH — and what it must be told is that the
 * key it last saw has changed.
 */
const detection = vi.hoisted(() => ({ invalidate: vi.fn() }));
vi.mock("@/lib/agents/detect-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/detect-cache")>()),
  invalidateAgentCache: detection.invalidate,
}));

const { PUT, DELETE } = await import("./route");
const { getProviderCredential } = await import("@/lib/credentials/store");

const URL = "http://localhost/api/agents/deepseek-credential";
const put = (body: unknown) =>
  PUT(
    new Request(URL, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

let home = "";

beforeEach(async () => {
  home = await scratchDir("deepseek-credential-route-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  detection.invalidate.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("/api/agents/deepseek-credential", () => {
  it("stores a submitted key without returning it, and re-points Agent detection", async () => {
    const secret = "sk-deepseek-never-echo";
    const response = await put({ apiKey: secret });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ credential: { configured: true, source: "stored" } });
    expect(text).not.toContain(secret);
    expect(await getProviderCredential("deepseek")).toEqual({ apiKey: secret, source: "stored" });
    expect(detection.invalidate).toHaveBeenCalled();
  });

  it("removes a stored credential, and re-points Agent detection", async () => {
    await put({ apiKey: "sk-deepseek-stored" });
    detection.invalidate.mockClear();

    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ credential: { configured: false, source: null } });
    expect(await getProviderCredential("deepseek")).toBeNull();
    expect(detection.invalidate).toHaveBeenCalled();
  });

  it("refuses browser replacement or removal of an environment-managed key", async () => {
    await put({ apiKey: "sk-deepseek-stored" });
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-deepseek-environment");

    expect((await put({ apiKey: "sk-shadow" })).status).toBe(409);
    expect((await DELETE()).status).toBe(409);
    // The stored key underneath is untouched by either refusal.
    const stored = await readFile(join(home, ".codewiki", "secrets.json"), "utf8");
    expect(stored).toContain("sk-deepseek-stored");
    expect(stored).not.toContain("sk-shadow");
  });

  it("rejects blank or unexpected request fields, storing nothing", async () => {
    expect((await put({ apiKey: " " })).status).toBe(400);
    expect((await put({ apiKey: "sk-deepseek-echo", echo: true })).status).toBe(400);
    expect(await getProviderCredential("deepseek")).toBeNull();
  });
});
