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

const { detect, helpMentionsFlag } = await import("./detect");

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

describe("helpMentionsFlag (ADR-0070's structured-output probe)", () => {
  // Excerpts of the help each CLI printed when its catalog entry was written.
  const claudeHelp = [
    "  --input-format <format>               Input format (only works with --print):",
    "  --json-schema <schema>                JSON Schema for structured output",
    "                                        validation (only works with --print).",
  ].join("\n");
  const codexHelp = [
    "      --output-schema <FILE>",
    "          Path to a JSON Schema file describing the model's final response shape",
  ].join("\r\n");

  it("finds a flag the help lists", () => {
    expect(helpMentionsFlag(claudeHelp, "--json-schema")).toBe(true);
    expect(helpMentionsFlag(codexHelp, "--output-schema")).toBe(true);
    expect(helpMentionsFlag("  --json-schema=<schema>", "--json-schema")).toBe(true);
    expect(helpMentionsFlag("  --json-schema", "--json-schema")).toBe(true);
  });

  it("does not take a longer flag, or a mention inside a word, for the flag", () => {
    expect(helpMentionsFlag("  --json-schema-file <path>", "--json-schema")).toBe(false);
    expect(helpMentionsFlag("  see x--json-schema", "--json-schema")).toBe(false);
  });

  it("reads a failed probe as no flag", () => {
    expect(helpMentionsFlag(null, "--json-schema")).toBe(false);
  });
});
