import { describe, expect, it } from "vitest";

import { parseArgs } from "./bench";

describe("bench argument parsing", () => {
  it("defaults to the frozen baseline treatment", () => {
    const args = parseArgs([]);
    expect([args.agentId, args.model, args.effort]).toEqual(["deepseek", "deepseek-v4-flash", "high"]);
  });

  it("lets a reference Agent pick its own model and effort", () => {
    const args = parseArgs(["--agent", "claude"]);
    expect([args.agentId, args.model, args.effort]).toEqual(["claude", undefined, undefined]);
  });

  it("keeps --model and --effort whichever side of --agent they are", () => {
    for (const argv of [
      ["--agent", "claude", "--model", "sonnet", "--effort", "max"],
      ["--model", "sonnet", "--effort", "max", "--agent", "claude"],
      ["--model", "sonnet", "--agent", "claude", "--effort", "max"],
    ]) {
      const args = parseArgs(argv);
      expect([args.agentId, args.model, args.effort], argv.join(" ")).toEqual(["claude", "sonnet", "max"]);
    }
  });

  it("fills only what the frozen Agent was not given", () => {
    const args = parseArgs(["--model", "deepseek-v4-pro", "--agent", "deepseek"]);
    expect([args.model, args.effort]).toEqual(["deepseek-v4-pro", "high"]);
  });
});
