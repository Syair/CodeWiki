import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

describe("DeepSeek credential store", () => {
  let home: string;
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "codewiki-credentials-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.DEEPSEEK_API_KEY;
    vi.resetModules();
  });

  afterEach(async () => {
    process.env.HOME = originalEnv.HOME;
    process.env.USERPROFILE = originalEnv.USERPROFILE;
    process.env.DEEPSEEK_API_KEY = originalEnv.DEEPSEEK_API_KEY;
    await rm(home, { recursive: true, force: true });
  });

  it("keeps all secret-file reads asynchronous", async () => {
    const source = await readFile(new URL("./credentials.ts", import.meta.url), "utf8");
    expect(source).not.toContain("readFileSync");
    expect(source).not.toContain("readStoredSync");
    process.env.DEEPSEEK_API_KEY = "sk-environment";
    const credentials = await import("./credentials");
    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: "sk-environment",
      source: "environment",
    });
  });

  it("persists a key outside the project and reads it back without exposing it in status", async () => {
    const credentials = await import("./credentials");
    const secret = "sk-deepseek-stored-secret";

    await credentials.saveDeepSeekCredential(secret);

    expect(credentials.credentialStorePath()).toBe(join(home, ".codewiki", "secrets.json"));
    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: secret,
      source: "stored",
    });
    expect(await credentials.getDeepSeekCredentialStatus()).toEqual({
      configured: true,
      source: "stored",
    });
    expect(JSON.stringify(await credentials.getDeepSeekCredentialStatus())).not.toContain(secret);
  });

  it("reads a valid legacy CodeWiki file and migrates it during a locked save", async () => {
    const credentials = await import("./credentials");
    const secret = "sk-legacy-secret";
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({ version: 1, providers: { deepseek: { apiKey: secret } } });
    await writeFile(legacyPath, legacy, "utf8");

    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: secret,
      source: "stored",
    });
    await expect(stat(credentials.credentialStorePath())).rejects.toMatchObject({ code: "ENOENT" });

    await credentials.saveDeepSeekCredential(secret);

    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(credentials.credentialStorePath(), "utf8")).toContain(secret);
    if (process.platform !== "win32") {
      expect((await stat(credentials.credentialStorePath())).mode & 0o777).toBe(0o600);
    }
  });

  it("never lets a synchronous legacy fallback overwrite an owned store", async () => {
    const credentials = await import("./credentials");
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({
      version: 1,
      providers: { deepseek: { apiKey: "sk-legacy-value" } },
    });
    await writeFile(legacyPath, legacy, "utf8");
    await mkdir(dirname(credentials.credentialStorePath()), { recursive: true });
    await writeFile(
      credentials.credentialStorePath(),
      JSON.stringify({ version: 1, providers: { deepseek: { apiKey: "sk-owned-value" } } }),
      "utf8",
    );

    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: "sk-owned-value",
      source: "stored",
    });
    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(credentials.credentialStorePath(), "utf8")).toContain("sk-owned-value");
  });

  it("leaves unrelated legacy JSON untouched and writes future keys only to the new path", async () => {
    const credentials = await import("./credentials");
    const legacy = '{"tool":"other","token":"do-not-touch"}';
    const legacyPath = join(home, "secrets.json");
    await writeFile(legacyPath, legacy, "utf8");

    expect(await credentials.getDeepSeekCredential()).toBeNull();
    await expect(stat(credentials.credentialStorePath())).rejects.toMatchObject({ code: "ENOENT" });

    await credentials.saveDeepSeekCredential("sk-new-location");

    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
    expect(await readFile(credentials.credentialStorePath(), "utf8")).toContain("sk-new-location");
    if (process.platform !== "win32") {
      expect((await stat(credentials.credentialStorePath())).mode & 0o777).toBe(0o600);
    }
  });

  it("does not resurrect a legacy key after the migrated key is removed", async () => {
    const credentials = await import("./credentials");
    const legacyPath = join(home, "secrets.json");
    const legacy = JSON.stringify({
      version: 1,
      providers: { deepseek: { apiKey: "sk-legacy-to-remove" } },
    });
    await writeFile(legacyPath, legacy, "utf8");

    expect((await credentials.getDeepSeekCredential())?.apiKey).toBe("sk-legacy-to-remove");
    await credentials.removeStoredDeepSeekCredential();

    expect(await credentials.getDeepSeekCredential()).toBeNull();
    expect(await readFile(legacyPath, "utf8")).toBe(legacy);
  });

  it("creates the secret file with owner-only POSIX permissions without changing home", async () => {
    const credentials = await import("./credentials");
    if (process.platform !== "win32") await chmod(home, 0o755);
    await credentials.saveDeepSeekCredential("sk-restricted");

    if (process.platform !== "win32") {
      expect((await stat(credentials.credentialStorePath())).mode & 0o777).toBe(0o600);
      expect((await stat(home)).mode & 0o777).toBe(0o755);
    }
  });

  it("gives the environment key precedence without overwriting the stored key", async () => {
    const credentials = await import("./credentials");
    await credentials.saveDeepSeekCredential("sk-stored");
    process.env.DEEPSEEK_API_KEY = "sk-environment";

    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: "sk-environment",
      source: "environment",
    });
    expect(await readFile(credentials.credentialStorePath(), "utf8")).toContain("sk-stored");
  });

  it("atomically replaces an existing stored key", async () => {
    const credentials = await import("./credentials");
    await credentials.saveDeepSeekCredential("sk-first");

    await credentials.saveDeepSeekCredential("sk-second");

    expect(await credentials.getDeepSeekCredential()).toEqual({
      apiKey: "sk-second",
      source: "stored",
    });
    const persisted = await readFile(credentials.credentialStorePath(), "utf8");
    expect(persisted).not.toContain("sk-first");
  });

  it("removes the stored key and deletes an otherwise empty secret file", async () => {
    const credentials = await import("./credentials");
    await credentials.saveDeepSeekCredential("sk-remove-me");

    await credentials.removeStoredDeepSeekCredential();

    await expect(stat(credentials.credentialStorePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await credentials.getDeepSeekCredentialStatus()).toEqual({
      configured: false,
      source: null,
    });
  });

  it("fails closed when the secret file is malformed", async () => {
    const credentials = await import("./credentials");
    await mkdir(dirname(credentials.credentialStorePath()), { recursive: true });
    await writeFile(credentials.credentialStorePath(), '{"version":1,"providers":', "utf8");

    expect(await credentials.getDeepSeekCredentialStatus()).toEqual({
      configured: false,
      source: null,
    });
  });
});
