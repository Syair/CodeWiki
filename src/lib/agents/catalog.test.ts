import { describe, expect, it } from "vitest";
import { AGENTS, modelArgsFor } from "./catalog";

const claude = AGENTS.find((a) => a.id === "claude")!;
const codex = AGENTS.find((a) => a.id === "codex")!;

/** Mirror invoke.ts's splice so the test asserts the actual command shape. */
function argvWithModel(
  entry: (typeof AGENTS)[number],
  model: string | undefined,
): string[] {
  const r = modelArgsFor(entry, model);
  if (!r.ok) throw new Error(r.message);
  const args = [...entry.invokeArgs];
  if (r.args.length > 0) args.splice(r.spliceAt, 0, ...r.args);
  return args;
}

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

  it("rejects any model for an agent that offers none", () => {
    expect(modelArgsFor(codex, "opus")).toMatchObject({ ok: false });
  });
});

describe("model argv ordering", () => {
  it("splices --model before claude's -p", () => {
    expect(argvWithModel(claude, "opus")).toEqual(["--model", "opus", "-p"]);
  });

  it("leaves the invocation untouched with no model", () => {
    expect(argvWithModel(claude, undefined)).toEqual(["-p"]);
    expect(argvWithModel(codex, undefined)).toEqual(["exec", "-"]);
  });
});
