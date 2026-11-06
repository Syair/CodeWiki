import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { getProviderCredential, saveProviderCredential } from "@/lib/credentials/store";
import { DELETE, PUT } from "./route";

/** The route over the real credential store, in a throwaway home. */
let home = "";

const put = (body: unknown) =>
  PUT(
    new Request("http://localhost/api/decisions/typesafe-credential", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  );

beforeEach(async () => {
  home = await scratchDir("typesafe-credential-route-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("TYPESAFE_API_KEY", undefined);
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("TypeSafe credentials use the DeepSeek lifecycle", () => {
  it("saves a trimmed key and returns status only", async () => {
    const response = await put({ apiKey: "  secret  " });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ credential: { configured: true, source: "stored" } });
    expect(await getProviderCredential("typesafe")).toEqual({ apiKey: "secret", source: "stored" });
  });

  it("removes only the stored TypeSafe key", async () => {
    await put({ apiKey: "typesafe-key" });
    await saveProviderCredential("deepseek", "sk-deepseek-key");

    expect((await DELETE()).status).toBe(200);

    expect(await getProviderCredential("typesafe")).toBeNull();
    expect(await getProviderCredential("deepseek")).toEqual({
      apiKey: "sk-deepseek-key",
      source: "stored",
    });
  });

  it("refuses edits to environment-managed keys", async () => {
    await put({ apiKey: "stored-key" });
    vi.stubEnv("TYPESAFE_API_KEY", "environment-key");

    expect((await put({ apiKey: "replacement" })).status).toBe(409);
    expect((await DELETE()).status).toBe(409);
    const stored = await readFile(join(home, ".codewiki", "secrets.json"), "utf8");
    expect(stored).toContain("stored-key");
    expect(stored).not.toContain("replacement");
  });

  it.each([{ apiKey: "" }, { apiKey: "x".repeat(4097) }, { apiKey: "secret", provider: "deepseek" }])(
    "rejects invalid inputs",
    async (body) => {
      expect((await put(body)).status).toBe(400);
      expect(await getProviderCredential("typesafe")).toBeNull();
      expect(await getProviderCredential("deepseek")).toBeNull();
    },
  );
});
