import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_DECISION_SETTINGS } from "./settings";
import { scratchDir } from "@/test/scratch-dir";
const location = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), homedir: () => location.home }));
beforeEach(async () => { location.home = await scratchDir("codewiki-decisions-"); vi.resetModules(); });
afterEach(async () => { await rm(location.home, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe("machine-local decision configuration and credentials", () => {
  it("defaults off, persists across reloads, and fails closed on invalid configuration", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "env-secret");
    let store = await import("./store");
    expect(await store.readDecisionSettings()).toEqual(DEFAULT_DECISION_SETTINGS);
    const enabled = { ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, consolidation: "active" as const } };
    await store.saveDecisionSettings(enabled);
    vi.resetModules(); store = await import("./store");
    expect(await store.readDecisionSettings()).toEqual(enabled);
    await writeFile(join(location.home, ".codewiki", "decisions.json"), '{"enabled":true}');
    expect(await store.readDecisionSettings()).toEqual(DEFAULT_DECISION_SETTINGS);
    await expect(store.saveDecisionSettings({ ...enabled, provider: "unknown" })).rejects.toThrow();
  });
  it("preserves both credentials through concurrent saves and independent removal", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", ""); vi.stubEnv("TYPESAFE_API_KEY", "");
    const credentials = await import("@/lib/credentials/store");
    await Promise.all([credentials.saveProviderCredential("deepseek", "deepseek-secret"), credentials.saveProviderCredential("typesafe", "jev-secret")]);
    expect(await credentials.getProviderCredential("deepseek")).toMatchObject({ apiKey: "deepseek-secret" });
    expect(await credentials.getProviderCredentialStatus("typesafe")).toEqual({ configured: true, source: "stored" });
    await credentials.removeStoredProviderCredential("deepseek");
    expect(await credentials.getProviderCredential("typesafe")).toMatchObject({ apiKey: "jev-secret" });
    await credentials.saveProviderCredential("deepseek", "replacement");
    await credentials.removeStoredProviderCredential("typesafe");
    expect(await credentials.getProviderCredential("deepseek")).toMatchObject({ apiKey: "replacement" });
    expect(await credentials.getProviderCredential("typesafe")).toBeNull();
  });
  it("environment keys take precedence and never appear in status", async () => {
    const credentials = await import("@/lib/credentials/store");
    await credentials.saveProviderCredential("typesafe", "stored-secret");
    vi.stubEnv("TYPESAFE_API_KEY", "env-secret");
    expect(await credentials.getProviderCredential("typesafe")).toEqual({ apiKey: "env-secret", source: "environment" });
    expect(JSON.stringify(await credentials.getProviderCredentialStatus("typesafe"))).not.toContain("secret");
    expect(await readFile(join(location.home, ".codewiki", "secrets.json"), "utf8")).toContain("stored-secret");
  });
  it("adding TypeSafe preserves a legacy DeepSeek key", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    await writeFile(join(location.home, "secrets.json"), JSON.stringify({ version: 1, providers: { deepseek: { apiKey: "legacy" } } }));
    const credentials = await import("@/lib/credentials/store");
    await credentials.saveProviderCredential("typesafe", "new-key");
    expect(await credentials.getProviderCredential("deepseek")).toMatchObject({ apiKey: "legacy" });
  });
  it("bounds telemetry history and strips unrecognized content on reads", async () => {
    const store = await import("./store");
    const report = { at: "2026-09-20", task: "consolidation" as const, mode: "shadow" as const, provider: "typesafe", model: "jev-1.13.0", outcome: "shadow" as const,
      candidates: 1, accepted: 1, abstained: 0, compared: 1, disagreements: 0, requests: 1, avoidedAgentCalls: 0, decisionMs: 1, totalMs: 2, baseline: "completed" as const };
    await mkdir(join(location.home, ".codewiki"), { recursive: true });
    await writeFile(join(location.home, ".codewiki", "decision-history.json"), JSON.stringify(Array.from({ length: 60 }, () => ({ ...report, prompt: "secret evidence" }))));
    await store.recordDecisionReview(report);
    const rows = await store.readDecisionHistory();
    expect(rows).toHaveLength(50); expect(JSON.stringify(rows)).not.toContain("secret evidence");
  });
});
