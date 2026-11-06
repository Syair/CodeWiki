import { afterEach, describe, expect, it, vi } from "vitest";

const credential = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("./catalog", async (importOriginal) => {
  const catalog = await importOriginal<typeof import("./catalog")>();
  return {
    ...catalog,
    AGENTS: catalog.AGENTS.filter((agent) => agent.id === "deepseek"),
  };
});

vi.mock("@/lib/credentials/store", () => ({ getProviderCredential: credential.get }));

const { detect } = await import("./detect");

afterEach(() => {
  credential.get.mockReset();
  vi.unstubAllEnvs();
});

describe("API Agent detection", () => {
  it("is unavailable without its server-side credential", async () => {
    credential.get.mockReturnValue(null);

    expect(await detect()).toEqual([
      expect.objectContaining({ id: "deepseek", transport: "api", available: false }),
    ]);
  });

  it("uses credential presence without exposing its value", async () => {
    const secret = "sk-deepseek-never-return-this";
    credential.get.mockReturnValue({ apiKey: secret, source: "stored" });

    const statuses = await detect();

    expect(statuses).toEqual([
      expect.objectContaining({
        id: "deepseek",
        transport: "api",
        available: true,
        api: expect.objectContaining({ credentialSource: "stored" }),
      }),
    ]);
    expect(JSON.stringify(statuses)).not.toContain(secret);
  });
});
