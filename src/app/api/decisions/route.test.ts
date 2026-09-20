import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
const deps = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), history: vi.fn(), credential: vi.fn() }));
vi.mock("@/lib/decisions/store", () => ({ readDecisionSettings: deps.read, saveDecisionSettings: deps.save, readDecisionHistory: deps.history }));
vi.mock("@/lib/agents/credentials", async (original) => ({ ...await original<typeof import("@/lib/agents/credentials")>(), getProviderCredentialStatus: deps.credential }));
import { GET, PUT } from "./route";
beforeEach(() => { vi.clearAllMocks(); deps.read.mockResolvedValue(DEFAULT_DECISION_SETTINGS); deps.save.mockResolvedValue(undefined); deps.history.mockResolvedValue([]); deps.credential.mockResolvedValue({ configured: false, source: null }); });
const put = (body: unknown) => PUT(new Request("http://localhost/api/decisions", { method: "PUT", body: JSON.stringify(body) }));
describe("decision settings endpoint", () => {
  it("returns off defaults, available models, and status without credentials", async () => {
    const body = await (await GET()).json();
    expect(body.settings).toEqual(DEFAULT_DECISION_SETTINGS);
    expect(body.providers[0].models[0].id).toBe("jev-1.13.0");
    expect(body.credential).toEqual({ configured: false, source: null });
    expect(body).not.toHaveProperty("apiKey");
  });
  it("refuses enabling without a key but always allows disabling", async () => {
    expect((await put({ ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, frontierAlias: "shadow" } })).status).toBe(409);
    expect(deps.save).not.toHaveBeenCalled();
    expect((await put(DEFAULT_DECISION_SETTINGS)).status).toBe(200);
  });
  it("can disable one step after key removal while another remains enabled", async () => {
    const previous = { ...DEFAULT_DECISION_SETTINGS, tasks: { consolidation: "active", frontierAlias: "shadow", scoutContext: "off" } };
    deps.read.mockResolvedValue(previous);
    const reduced = { ...previous, tasks: { ...previous.tasks, consolidation: "off" } };
    expect((await put(reduced)).status).toBe(200);
    expect(deps.save).toHaveBeenCalledWith(reduced);
    expect((await put({ ...reduced, tasks: { ...reduced.tasks, scoutContext: "shadow" } })).status).toBe(409);
  });
  it("persists the selected mode with a configured credential", async () => {
    deps.credential.mockResolvedValue({ configured: true, source: "environment" });
    const settings = { ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, consolidation: "active" as const } };
    expect((await put(settings)).status).toBe(200); expect(deps.save).toHaveBeenCalledWith(settings);
  });
  it.each([{ enabled: true }, { ...DEFAULT_DECISION_SETTINGS, model: "jev-latest" }, { ...DEFAULT_DECISION_SETTINGS, apiKey: "not-here" }])("rejects malformed or unregistered settings", async (body) => {
    expect((await put(body)).status).toBe(400); expect(deps.save).not.toHaveBeenCalled();
  });
});
