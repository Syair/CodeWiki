import { describe, expect, it } from "vitest";
import { describeAgentSelection } from "./selection-display";

const agents = [
  {
    id: "claude",
    name: "Claude Code",
    model: {
      flag: ["--model"],
      spliceAt: 0,
      options: [{ id: "sonnet", label: "Sonnet" }],
    },
  },
] as const;

describe("describeAgentSelection", () => {
  it("names an explicit pinned model", () => {
    expect(describeAgentSelection(agents, "claude", "sonnet")).toEqual({
      agentName: "Claude Code",
      modelLabel: "Sonnet",
      summary: "Claude Code · Sonnet",
      pinned: true,
      title: "CodeWiki will pass --model sonnet to Claude Code.",
    });
  });

  it("makes an unpinned CLI default explicit", () => {
    expect(describeAgentSelection(agents, "claude", "")).toEqual({
      agentName: "Claude Code",
      modelLabel: "CLI default · not pinned",
      summary: "Claude Code · CLI default · not pinned",
      pinned: false,
      title:
        "CodeWiki will not pass --model; Claude Code will use its own configured default.",
    });
  });
});
