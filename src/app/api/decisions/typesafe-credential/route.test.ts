import { beforeEach, describe, expect, it, vi } from "vitest";
const deps = vi.hoisted(() => ({ status: vi.fn(), save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/agents/credentials", async (original) => ({ ...await original<typeof import("@/lib/agents/credentials")>(), getProviderCredentialStatus: deps.status, saveProviderCredential: deps.save, removeStoredProviderCredential: deps.remove }));
import { PUT, DELETE } from "./route";
beforeEach(() => { vi.clearAllMocks(); deps.status.mockResolvedValue({ configured: false, source: null }); });
const put = (body: unknown) => PUT(new Request("http://localhost/api/decisions/typesafe-credential", { method: "PUT", body: JSON.stringify(body) }));
describe("TypeSafe credentials use the DeepSeek lifecycle", () => {
  it("saves a trimmed key and returns status only", async () => {
    const response = await put({ apiKey: "  secret  " });
    expect(response.status).toBe(200); expect(deps.save).toHaveBeenCalledWith("typesafe", "secret");
    expect(await response.json()).toEqual({ credential: { configured: true, source: "stored" } });
  });
  it("removes only the stored TypeSafe key", async () => {
    expect((await DELETE()).status).toBe(200); expect(deps.remove).toHaveBeenCalledWith("typesafe");
  });
  it("refuses edits to environment-managed keys", async () => {
    deps.status.mockResolvedValue({ configured: true, source: "environment" });
    expect((await put({ apiKey: "replacement" })).status).toBe(409);
    expect((await DELETE()).status).toBe(409);
    expect(deps.save).not.toHaveBeenCalled(); expect(deps.remove).not.toHaveBeenCalled();
  });
  it.each([{ apiKey: "" }, { apiKey: "x".repeat(4097) }, { apiKey: "secret", provider: "deepseek" }])("rejects invalid inputs", async (body) => {
    expect((await put(body)).status).toBe(400); expect(deps.save).not.toHaveBeenCalled();
  });
});
