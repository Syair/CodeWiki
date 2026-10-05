import { describe, expect, it } from "vitest";
import { AGENTS, effortArgsFor, modelArgsFor } from "./catalog";

const claude = AGENTS.find((a) => a.id === "claude")!;
const codex = AGENTS.find((a) => a.id === "codex")!;
const deepseek = AGENTS.find((a) => a.id === "deepseek")!;

describe("modelArgsFor", () => {
  it("returns an empty fragment when no model is requested", () => {
    expect(modelArgsFor(claude, undefined)).toEqual({
      ok: true,
      args: [],
      spliceAt: 0,
    });
  });

  it("maps an allowlisted id to its flag fragment", () => {
    expect(modelArgsFor(claude, "sonnet")).toEqual({
      ok: true,
      args: ["--model", "sonnet"],
      spliceAt: 0,
    });
  });

  it("rejects an id that is not in the agent's allowlist", () => {
    // The invariant that keeps only catalog constants on the command line.
    expect(modelArgsFor(claude, "gpt-4o")).toMatchObject({ ok: false });
  });

  it("maps an allowlisted Codex model to its flag fragment", () => {
    expect(modelArgsFor(codex, "gpt-5.6")).toEqual({
      ok: true,
      args: ["--model", "gpt-5.6"],
      spliceAt: 1,
    });
  });

  it("keeps API models out of CLI argv construction", () => {
    expect(modelArgsFor(deepseek, "deepseek-v4-flash")).toMatchObject({
      ok: false,
    });
    expect(deepseek.api?.defaultModel).toBe("deepseek-v4-flash");
  });
});

describe("effortArgsFor", () => {
  it("maps Claude effort to its native flag", () => {
    expect(effortArgsFor(claude, "sonnet", "medium")).toEqual({
      ok: true,
      args: ["--effort", "medium"],
      spliceAt: 0,
    });
  });

  it("maps Codex effort to a fixed config override", () => {
    expect(effortArgsFor(codex, "gpt-5.6-terra", "low")).toEqual({
      ok: true,
      args: ["--config", 'model_reasoning_effort="low"'],
      spliceAt: 1,
    });
  });

  it("requires a pinned model and rejects unsupported levels", () => {
    expect(effortArgsFor(claude, undefined, "low")).toMatchObject({ ok: false });
    expect(effortArgsFor(claude, "haiku", "low")).toMatchObject({ ok: false });
    expect(effortArgsFor(codex, "gpt-5.4", "max")).toMatchObject({ ok: false });
  });
});
