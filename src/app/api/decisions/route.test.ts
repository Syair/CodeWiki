import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import { scratchDir } from "@/test/scratch-dir";
import { DEFAULT_DECISION_SETTINGS, type DecisionSettings } from "@/lib/decisions/settings";
import { removeStoredProviderCredential, saveProviderCredential } from "@/lib/credentials/store";
import { GET, PUT } from "./route";

/** The route over the real settings and credential stores, in a throwaway home. */
let home = "";

const put = (body: unknown) =>
  PUT(new Request("http://localhost/api/decisions", { method: "PUT", body: JSON.stringify(body) }));
const saved = async (): Promise<DecisionSettings> => (await (await GET()).json()).settings;
const withTasks = (tasks: Partial<DecisionSettings["tasks"]>): DecisionSettings => ({
  ...DEFAULT_DECISION_SETTINGS,
  tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, ...tasks },
});

beforeEach(async () => {
  home = await scratchDir("decisions-route-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("TYPESAFE_API_KEY", undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("decision settings endpoint", () => {
  it("returns off defaults, available models, and status without credentials", async () => {
    const body = await (await GET()).json();
    expect(body.settings).toEqual(DEFAULT_DECISION_SETTINGS);
    expect(body.providers[0].models[0].id).toBe("jev-1.13.0");
    expect(body.credential).toEqual({ configured: false, source: null });
    expect(body.history).toEqual([]);
    expect(body).not.toHaveProperty("apiKey");
  });

  it("refuses enabling without a key but always allows disabling", async () => {
    expect((await put(withTasks({ frontierAlias: "shadow" }))).status).toBe(409);
    expect(await saved()).toEqual(DEFAULT_DECISION_SETTINGS);
    expect((await put(DEFAULT_DECISION_SETTINGS)).status).toBe(200);
  });

  it("can disable one step after key removal while another remains enabled", async () => {
    await saveProviderCredential("typesafe", "typesafe-key");
    const previous = withTasks({ consolidation: "active", frontierAlias: "shadow", scoutContext: "off" });
    expect((await put(previous)).status).toBe(200);
    await removeStoredProviderCredential("typesafe");

    const reduced = { ...previous, tasks: { ...previous.tasks, consolidation: "off" as const } };
    expect((await put(reduced)).status).toBe(200);
    expect(await saved()).toEqual(reduced);
    expect((await put({ ...reduced, tasks: { ...reduced.tasks, scoutContext: "shadow" } })).status).toBe(409);
    expect(await saved()).toEqual(reduced);
  });

  it("persists the selected mode with a configured credential", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "typesafe-environment-key");
    const settings = withTasks({ consolidation: "active" });

    expect((await put(settings)).status).toBe(200);
    expect(await saved()).toEqual(settings);
  });

  it.each([
    { enabled: true },
    { ...DEFAULT_DECISION_SETTINGS, model: "jev-latest" },
    { ...DEFAULT_DECISION_SETTINGS, apiKey: "not-here" },
  ])("rejects malformed or unregistered settings", async (body) => {
    vi.stubEnv("TYPESAFE_API_KEY", "typesafe-environment-key");
    const settings = withTasks({ consolidation: "active" });
    await put(settings);

    expect((await put(body)).status).toBe(400);
    expect(await saved()).toEqual(settings);
  });
});
