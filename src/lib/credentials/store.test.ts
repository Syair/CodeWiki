import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";

describe("credential store", () => {
  let home: string;
  const storePath = () => join(home, ".codewiki", "secrets.json");
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    home = await scratchDir("codewiki-credentials-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    vi.resetModules();
  });

  afterEach(async () => {
    process.env.HOME = originalEnv.HOME;
    process.env.USERPROFILE = originalEnv.USERPROFILE;
    for (const name of ["DEEPSEEK_API_KEY", "TYPESAFE_API_KEY"] as const) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
    await rm(home, { recursive: true, force: true });
  });

  it("keeps all secret-file reads asynchronous", async () => {
    const source = await readFile(new URL("./store.ts", import.meta.url), "utf8");
    expect(source).not.toContain("readFileSync");
    expect(source).not.toContain("readStoredSync");
    process.env.DEEPSEEK_API_KEY = "sk-environment";
    const credentials = await import("./store");
    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: "sk-environment",
      source: "environment",
    });
  });

  it("persists a key outside the project and reads it back without exposing it in status", async () => {
    const credentials = await import("./store");
    const secret = "sk-deepseek-stored-secret";

    await credentials.saveProviderCredential("deepseek", secret);

    expect(storePath()).toBe(join(home, ".codewiki", "secrets.json"));
    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: secret,
      source: "stored",
    });
    expect(await credentials.getProviderCredentialStatus("deepseek")).toEqual({
      configured: true,
      source: "stored",
    });
    expect(JSON.stringify(await credentials.getProviderCredentialStatus("deepseek"))).not.toContain(secret);
  });

  it("reads a valid legacy CodeWiki file and migrates it during a locked save", async () => {
    const credentials = await import("./store");
    const secret = "sk-legacy-secret";
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({ version: 1, providers: { deepseek: { apiKey: secret } } });
    await writeFile(legacyPath, legacy, "utf8");

    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: secret,
      source: "stored",
    });
    await expect(stat(storePath())).rejects.toMatchObject({ code: "ENOENT" });

    await credentials.saveProviderCredential("deepseek", secret);

    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(storePath(), "utf8")).toContain(secret);
    if (process.platform !== "win32") {
      expect((await stat(storePath())).mode & 0o777).toBe(0o600);
    }
  });

  it("uses only the test state directory for stored credentials when it is set", async () => {
    const testDir = join(home, "test-state");
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({ version: 1, providers: { deepseek: { apiKey: "sk-legacy" } } });
    await writeFile(legacyPath, legacy, "utf8");
    vi.stubEnv("CODEWIKI_TEST_STATE_DIR", testDir);
    try {
      const credentials = await import("./store");
      expect(await credentials.getProviderCredential("deepseek")).toBeNull();
      await credentials.saveProviderCredential("deepseek", "sk-test");
      expect(await readFile(join(testDir, "secrets.json"), "utf8")).toContain("sk-test");
      expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never lets a synchronous legacy fallback overwrite an owned store", async () => {
    const credentials = await import("./store");
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({
      version: 1,
      providers: { deepseek: { apiKey: "sk-legacy-value" } },
    });
    await writeFile(legacyPath, legacy, "utf8");
    await mkdir(dirname(storePath()), { recursive: true });
    await writeFile(
      storePath(),
      JSON.stringify({ version: 1, providers: { deepseek: { apiKey: "sk-owned-value" } } }),
      "utf8",
    );

    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: "sk-owned-value",
      source: "stored",
    });
    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(storePath(), "utf8")).toContain("sk-owned-value");
  });

  it("leaves unrelated legacy JSON untouched and writes future keys only to the new path", async () => {
    const credentials = await import("./store");
    const legacy = '{"tool":"other","token":"do-not-touch"}';
    const legacyPath = join(home, "secrets.json");
    await writeFile(legacyPath, legacy, "utf8");

    expect(await credentials.getProviderCredential("deepseek")).toBeNull();
    await expect(stat(storePath())).rejects.toMatchObject({ code: "ENOENT" });

    await credentials.saveProviderCredential("deepseek", "sk-new-location");

    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(storePath(), "utf8")).toContain("sk-new-location");
    if (process.platform !== "win32") {
      expect((await stat(storePath())).mode & 0o777).toBe(0o600);
    }
  });

  it("does not resurrect a legacy key after the migrated key is removed", async () => {
    const credentials = await import("./store");
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({
      version: 1,
      providers: { deepseek: { apiKey: "sk-legacy-to-remove" } },
    });
    await writeFile(legacyPath, legacy, "utf8");

    expect((await credentials.getProviderCredential("deepseek"))?.apiKey).toBe("sk-legacy-to-remove");
    await credentials.removeStoredProviderCredential("deepseek");

    expect(await credentials.getProviderCredential("deepseek")).toBeNull();
    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
  });

  it("creates the secret file with owner-only POSIX permissions without changing home", async () => {
    const credentials = await import("./store");
    if (process.platform !== "win32") await chmod(home, 0o755);
    await credentials.saveProviderCredential("deepseek", "sk-restricted");

    if (process.platform !== "win32") {
      expect((await stat(storePath())).mode & 0o777).toBe(0o600);
      expect((await stat(home)).mode & 0o777).toBe(0o755);
    }
  });

  it("gives the environment key precedence without overwriting the stored key", async () => {
    const credentials = await import("./store");
    await credentials.saveProviderCredential("deepseek", "sk-stored");
    process.env.DEEPSEEK_API_KEY = "sk-environment";

    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: "sk-environment",
      source: "environment",
    });
    expect(await readFile(storePath(), "utf8")).toContain("sk-stored");
  });

  it("atomically replaces an existing stored key", async () => {
    const credentials = await import("./store");
    await credentials.saveProviderCredential("deepseek", "sk-first");

    await credentials.saveProviderCredential("deepseek", "sk-second");

    expect(await credentials.getProviderCredential("deepseek")).toEqual({
      apiKey: "sk-second",
      source: "stored",
    });
    const persisted = await readFile(storePath(), "utf8");
    expect(persisted).not.toContain("sk-first");
  });

  it("removes the stored key and deletes an otherwise empty secret file", async () => {
    const credentials = await import("./store");
    await credentials.saveProviderCredential("deepseek", "sk-remove-me");

    await credentials.removeStoredProviderCredential("deepseek");

    await expect(stat(storePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await credentials.getProviderCredentialStatus("deepseek")).toEqual({
      configured: false,
      source: null,
    });
  });

  it("fails closed when the secret file is malformed", async () => {
    const credentials = await import("./store");
    await mkdir(dirname(storePath()), { recursive: true });
    await writeFile(storePath(), '{"version":1,"providers":', "utf8");

    expect(await credentials.getProviderCredentialStatus("deepseek")).toEqual({
      configured: false,
      source: null,
    });
  });

  it("knows every provider's key for redaction, stored or in the environment, each once", async () => {
    const credentials = await import("./store");
    await credentials.saveProviderCredential("typesafe", "ts-stored-secret");
    process.env.DEEPSEEK_API_KEY = "ds-env-secret";
    expect((await credentials.allKnownSecrets()).sort()).toEqual(["ds-env-secret", "ts-stored-secret"]);

    process.env.TYPESAFE_API_KEY = "ts-env-secret";
    expect(await credentials.allKnownSecrets()).toContain("ts-env-secret");
  });
});
