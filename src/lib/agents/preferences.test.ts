import { describe, expect, it } from "vitest";
import {
  parseAgentPreferences,
  preferredEffortForAgent,
  preferredModelForAgent,
  resolveAgentSelection,
  withPreferredAgent,
  withPreferredEffort,
  withPreferredModel,
} from "./preferences";

const model = (ids: string[]) => ({
  flag: ["--model"],
  spliceAt: 0,
  options: ids.map((id) => ({
    id,
    label: id,
    efforts: ["low", "medium", "high"] as const,
  })),
});

const agents = [
  { id: "claude", available: true, model: model(["sonnet", "opus"]) },
  { id: "codex", available: true, model: model(["gpt-5.6"]) },
];

describe("Agent preferences", () => {
  it("keeps independent selections for each feature profile", () => {
    let preferences = parseAgentPreferences(null);
    preferences = withPreferredAgent(preferences, "claude", "planning");
    preferences = withPreferredModel(
      preferences,
      "claude",
      "opus",
      "planning",
    );
    preferences = withPreferredEffort(
      preferences,
      "claude",
      "opus",
      "high",
      "planning",
    );
    preferences = withPreferredAgent(preferences, "codex", "generation");
    preferences = withPreferredModel(
      preferences,
      "codex",
      "gpt-5.6",
      "generation",
    );
    preferences = withPreferredEffort(
      preferences,
      "codex",
      "gpt-5.6",
      "medium",
      "generation",
    );

    expect(resolveAgentSelection(agents, preferences, "planning")).toEqual({
      agentId: "claude",
      model: "opus",
      effort: "high",
    });
    expect(resolveAgentSelection(agents, preferences, "generation")).toEqual({
      agentId: "codex",
      model: "gpt-5.6",
      effort: "medium",
    });
    expect(resolveAgentSelection(agents, preferences, "maintenance")).toEqual({
      agentId: "claude",
      model: "",
      effort: "",
    });
  });

  it("keeps a separate model choice for each Agent within one profile", () => {
    let preferences = parseAgentPreferences(null);
    preferences = withPreferredModel(preferences, "claude", "sonnet");
    preferences = withPreferredModel(preferences, "codex", "gpt-5.6");

    expect(
      resolveAgentSelection(
        agents,
        withPreferredAgent(preferences, "claude"),
      ),
    ).toEqual({ agentId: "claude", model: "sonnet", effort: "" });
    expect(
      resolveAgentSelection(agents, withPreferredAgent(preferences, "codex")),
    ).toEqual({ agentId: "codex", model: "gpt-5.6", effort: "" });
  });

  it("falls back safely when a stored Agent or model is stale", () => {
    let preferences = parseAgentPreferences(null);
    preferences = withPreferredAgent(preferences, "missing", "planning");
    preferences = withPreferredModel(
      preferences,
      "claude",
      "retired-model",
      "planning",
    );
    expect(resolveAgentSelection(agents, preferences, "planning")).toEqual({
      agentId: "claude",
      model: "",
      effort: "",
    });
    // Page writing degrades to its default Agent, whose default model this
    // runtime does not offer, so the CLI default applies (ADR-0058).
    expect(
      resolveAgentSelection(agents, withPreferredAgent(preferences, "missing")),
    ).toEqual({ agentId: "codex", model: "", effort: "" });
  });

  it("only returns allowlisted request defaults for the requested profile", () => {
    let preferences = parseAgentPreferences(null);
    preferences = withPreferredModel(
      preferences,
      "codex",
      "gpt-5.6",
      "maintenance",
    );
    preferences = withPreferredEffort(
      preferences,
      "codex",
      "gpt-5.6",
      "low",
      "maintenance",
    );
    const catalog = [
      { id: "codex", model: model(["gpt-5.6"]) },
      { id: "claude", model: model(["sonnet"]) },
    ];
    expect(
      preferredModelForAgent(
        "codex",
        preferences,
        catalog,
        "maintenance",
      ),
    ).toBe("gpt-5.6");
    expect(
      preferredEffortForAgent(
        "codex",
        "gpt-5.6",
        preferences,
        catalog,
        "maintenance",
      ),
    ).toBe("low");
    expect(
      preferredModelForAgent("codex", preferences, catalog, "planning"),
    ).toBe("");
  });

  describe("page-writing default (ADR-0058)", () => {
    const gpt6 = [
      { id: "claude", available: true, model: model(["sonnet"]) },
      { id: "codex", available: true, model: model(["gpt-6-sol", "gpt-5.6"]) },
    ];

    it("starts page writing on Codex GPT-6 Sol at Low effort", () => {
      expect(resolveAgentSelection(gpt6, parseAgentPreferences(null))).toEqual({
        agentId: "codex",
        model: "gpt-6-sol",
        effort: "low",
      });
      expect(
        resolveAgentSelection(gpt6, parseAgentPreferences(null), "planning"),
      ).toEqual({ agentId: "claude", model: "", effort: "" });
    });

    it("yields to any explicit choice, including Provider default", () => {
      const base = parseAgentPreferences(null);
      expect(
        resolveAgentSelection(gpt6, withPreferredAgent(base, "claude")),
      ).toEqual({ agentId: "claude", model: "", effort: "" });
      expect(
        resolveAgentSelection(gpt6, withPreferredModel(base, "codex", "")),
      ).toEqual({ agentId: "codex", model: "", effort: "" });
      expect(
        resolveAgentSelection(
          gpt6,
          withPreferredEffort(base, "codex", "gpt-6-sol", ""),
        ),
      ).toEqual({ agentId: "codex", model: "gpt-6-sol", effort: "" });
      expect(
        resolveAgentSelection(
          gpt6,
          withPreferredModel(base, "codex", "gpt-5.6"),
        ),
      ).toEqual({ agentId: "codex", model: "gpt-5.6", effort: "" });
    });

    it("keeps an explicit Provider default across a storage round trip", () => {
      const stored = JSON.stringify(
        withPreferredEffort(
          withPreferredModel(parseAgentPreferences(null), "codex", ""),
          "codex",
          "gpt-6-sol",
          "",
        ),
      );
      const parsed = parseAgentPreferences(stored).profiles.generation;
      expect(parsed.models).toEqual({ codex: "" });
      expect(parsed.efforts).toEqual({ codex: { "gpt-6-sol": "" } });
    });

    it("applies to picker-less requests for the default Agent only", () => {
      const preferences = parseAgentPreferences(null);
      expect(preferredModelForAgent("codex", preferences)).toBe("gpt-6-sol");
      expect(
        preferredEffortForAgent("codex", "gpt-6-sol", preferences),
      ).toBe("low");
      expect(preferredEffortForAgent("codex", "gpt-5.6-sol", preferences)).toBe(
        "",
      );
      expect(preferredModelForAgent("claude", preferences)).toBe("");
      expect(
        preferredModelForAgent("codex", preferences, undefined, "maintenance"),
      ).toBe("");
    });
  });

  it("ignores malformed storage", () => {
    expect(parseAgentPreferences("not json")).toEqual({
      version: 3,
      profiles: {
        planning: { agentId: "", models: {}, efforts: {} },
        generation: { agentId: "", models: {}, efforts: {} },
        maintenance: { agentId: "", models: {}, efforts: {} },
        ask: { agentId: "", models: {}, efforts: {} },
      },
    });
  });

  it("migrates the former global preference into every profile", () => {
    const preferences = parseAgentPreferences(
      JSON.stringify({
        version: 2,
        agentId: "claude",
        models: { claude: "sonnet" },
        efforts: { claude: { sonnet: "medium" } },
      }),
    );
    for (const profile of [
      "planning",
      "generation",
      "maintenance",
    ] as const) {
      expect(resolveAgentSelection(agents, preferences, profile)).toEqual({
        agentId: "claude",
        model: "sonnet",
        effort: "medium",
      });
    }
  });
});
