import { beforeEach, describe, expect, it, vi } from "vitest";

const credentials = vi.hoisted(() => ({
  getStatus: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock("@/lib/credentials/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/credentials/store")>()),
  getProviderCredentialStatus: credentials.getStatus,
  saveProviderCredential: credentials.save,
  removeStoredProviderCredential: credentials.remove,
}));
vi.mock("@/lib/agents/detect-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/detect-cache")>()),
  invalidateAgentCache: credentials.invalidate,
}));

const { PUT, DELETE } = await import("./route");

beforeEach(() => {
  vi.clearAllMocks();
  credentials.getStatus.mockReturnValue({ configured: false, source: null });
});

describe("/api/agents/deepseek-credential", () => {
  it("stores a submitted key without returning it", async () => {
    const secret = "sk-deepseek-never-echo";
    const response = await PUT(
      new Request("http://localhost/api/agents/deepseek-credential", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: secret }),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(credentials.save).toHaveBeenCalledWith("deepseek", secret);
    expect(credentials.invalidate).toHaveBeenCalledOnce();
    expect(JSON.parse(text)).toEqual({
      credential: { configured: true, source: "stored" },
    });
    expect(text).not.toContain(secret);
  });

  it("removes a stored credential and invalidates Agent detection", async () => {
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(credentials.remove).toHaveBeenCalledExactlyOnceWith("deepseek");
    expect(credentials.invalidate).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({
      credential: { configured: false, source: null },
    });
  });

  it("refuses browser replacement or removal of an environment-managed key", async () => {
    credentials.getStatus.mockReturnValue({ configured: true, source: "environment" });
    const request = new Request("http://localhost/api/agents/deepseek-credential", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "sk-shadow" }),
    });

    expect((await PUT(request)).status).toBe(409);
    expect((await DELETE()).status).toBe(409);
    expect(credentials.save).not.toHaveBeenCalled();
    expect(credentials.remove).not.toHaveBeenCalled();
  });

  it("rejects blank or unexpected request fields", async () => {
    const response = await PUT(
      new Request("http://localhost/api/agents/deepseek-credential", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: " ", echo: true }),
      }),
    );

    expect(response.status).toBe(400);
    expect(credentials.save).not.toHaveBeenCalled();
  });
});
