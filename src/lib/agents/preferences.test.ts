import { describe, expect, it } from "vitest";
import {
  parseAgentPreferences,
  preferredModelForAgent,
  resolveAgentSelection,
  withPreferredAgent,
  withPreferredModel,
} from "./preferences";

const model = (ids: string[]) => ({
  flag: ["--model"],
  spliceAt: 0,
  options: ids.map((id) => ({ id, label: id })),
});

describe("Agent preferences", () => {
  it("keeps a separate model choice for each Agent", () => {
    let preferences = parseAgentPreferences(null);
    preferences = withPreferredModel(preferences, "claude", "sonnet");
    preferences = withPreferredModel(preferences, "codex", "gpt-5.6");

    const agents = [
      { id: "claude", available: true, model: model(["sonnet"]) },
      { id: "codex", available: true, model: model(["gpt-5.6"]) },
    ];
    expect(
      resolveAgentSelection(agents, withPreferredAgent(preferences, "claude")),
    ).toEqual({ agentId: "claude", model: "sonnet" });
    expect(
      resolveAgentSelection(agents, withPreferredAgent(preferences, "codex")),
    ).toEqual({ agentId: "codex", model: "gpt-5.6" });
  });

  it("falls back safely when a stored Agent or model is stale", () => {
    const preferences = {
      ...parseAgentPreferences(null),
      agentId: "missing",
      models: { claude: "retired-model" },
    };
    expect(
      resolveAgentSelection(
        [{ id: "claude", available: true, model: model(["sonnet"]) }],
        preferences,
      ),
    ).toEqual({ agentId: "claude", model: "" });
  });

  it("only returns allowlisted request defaults", () => {
    const preferences = {
      ...parseAgentPreferences(null),
      models: { codex: "gpt-5.6", claude: "not-allowed" },
    };
    const catalog = [
      { id: "codex", model: model(["gpt-5.6"]) },
      { id: "claude", model: model(["sonnet"]) },
    ];
    expect(preferredModelForAgent("codex", preferences, catalog)).toBe("gpt-5.6");
    expect(preferredModelForAgent("claude", preferences, catalog)).toBe("");
  });

  it("ignores malformed storage", () => {
    expect(parseAgentPreferences("not json")).toEqual({
      version: 1,
      agentId: "",
      models: {},
    });
  });
});
