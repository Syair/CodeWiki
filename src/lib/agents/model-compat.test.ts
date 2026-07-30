import { describe, expect, it } from "vitest";
import { AGENTS } from "./catalog";
import { filterModelConfigForRuntime } from "./model-compat";

const claude = AGENTS.find((agent) => agent.id === "claude")!;
const codex = AGENTS.find((agent) => agent.id === "codex")!;

function codexCatalog(
  models: Array<{
    slug: string;
    visibility?: "list" | "hide";
    efforts?: string[];
  }>,
): string {
  return JSON.stringify({
    models: models.map((model) => ({
      slug: model.slug,
      visibility: model.visibility ?? "list",
      supported_reasoning_levels: (model.efforts ?? []).map((effort) => ({
        effort,
      })),
    })),
  });
}

describe("filterModelConfigForRuntime", () => {
  it("keeps static aliases for agents without runtime discovery", () => {
    expect(filterModelConfigForRuntime(claude, null)).toEqual({
      model: claude.model,
      source: "static",
    });
  });

  it("offers only models listed by the installed Codex runtime", () => {
    const result = filterModelConfigForRuntime(
      codex,
      codexCatalog([
        {
          slug: "gpt-5.6-terra",
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        { slug: "gpt-5.4", efforts: ["low", "medium", "high", "xhigh"] },
        { slug: "codex-auto-review", visibility: "hide" },
      ]),
    );

    expect(result.source).toBe("runtime");
    expect(result.model?.options.map((option) => option.id)).toEqual([
      "gpt-5.6-terra",
      "gpt-5.4",
    ]);
  });

  it("intersects effort choices with the runtime model catalog", () => {
    const result = filterModelConfigForRuntime(
      codex,
      codexCatalog([
        { slug: "gpt-5.6-terra", efforts: ["low", "medium"] },
      ]),
    );

    expect(result.model?.options[0].efforts).toEqual(["low", "medium"]);
  });

  it("falls back to CLI defaults when an older runtime cannot list models", () => {
    const result = filterModelConfigForRuntime(codex, null);

    expect(result.source).toBe("cli-default");
    expect(result.model?.options).toEqual([]);
    expect(result.warning).toMatch(/CLI default/i);
  });

  it("falls back to CLI defaults for malformed probe output", () => {
    const result = filterModelConfigForRuntime(codex, "not json");

    expect(result.source).toBe("cli-default");
    expect(result.model?.options).toEqual([]);
  });
});
