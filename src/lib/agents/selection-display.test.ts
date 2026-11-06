import { describe, expect, it } from "vitest";
import { AGENTS } from "./catalog";
import { describeAgentSelection } from "./selection-display";

const agents = [
  {
    id: "claude",
    name: "Claude Code",
    transport: "cli",
    model: {
      flag: ["--model"],
      spliceAt: 0,
      options: [
        {
          id: "sonnet",
          label: "Sonnet",
          efforts: ["low", "medium", "high"] as const,
        },
      ],
    },
    effort: {
      spliceAt: 0,
      options: [
        { id: "low", label: "Low", args: ["--effort", "low"] },
        { id: "medium", label: "Medium", args: ["--effort", "medium"] },
        { id: "high", label: "High", args: ["--effort", "high"] },
      ],
    },
  },
] as const;

describe("describeAgentSelection", () => {
  it("names an explicit pinned model and effort", () => {
    expect(
      describeAgentSelection(agents, "claude", "sonnet", "medium"),
    ).toEqual({
      agentName: "Claude Code",
      modelLabel: "Sonnet",
      effortLabel: "Medium",
      summary: "Claude Code · Sonnet · Medium effort",
      pinned: true,
      title:
        "CodeWiki will pin model sonnet with medium effort for Claude Code.",
    });
  });

  it("makes unpinned CLI defaults explicit", () => {
    expect(describeAgentSelection(agents, "claude", "")).toEqual({
      agentName: "Claude Code",
      modelLabel: "CLI default · not pinned",
      effortLabel: null,
      summary: "Claude Code · CLI default · not pinned",
      pinned: false,
      title:
        "CodeWiki will not pin a model or effort; Claude Code will use its own configured defaults.",
    });
  });

  it("names the catalog default an API Agent runs when no model is chosen", () => {
    // resolveAgent binds an unpinned API Agent to its catalog default, so the
    // badge must say which model runs, not that the provider picks one.
    const deepseek = AGENTS.find((agent) => agent.id === "deepseek")!;
    const defaultModel = deepseek.api!.defaultModel;
    const label = deepseek.model!.options.find((option) => option.id === defaultModel)!.label;
    const display = describeAgentSelection(AGENTS, "deepseek", "", "high");
    expect(display).toMatchObject({
      modelLabel: label,
      effortLabel: "High",
      summary: `DeepSeek API · ${label} · High effort`,
      pinned: true,
    });
    expect(display.title).toContain(defaultModel);
    expect(display.title).not.toMatch(/its own configured defaults/);
  });
});
