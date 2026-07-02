import { describe, expect, it } from "vitest";
import { resolveAgent, type AgentStatus } from "./index";

const status = (id: string, available: boolean): AgentStatus => ({
  id,
  name: id,
  binary: id,
  available,
  path: available ? `/usr/bin/${id}` : null,
  version: null,
  invokeArgs: ["-p"],
});

const AGENTS = [status("claude", false), status("codex", true)];

describe("resolveAgent", () => {
  it("resolves a known, available id to an invokable agent", () => {
    const r = resolveAgent("codex", AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports an unknown id as unknown (callers map to not-found)", () => {
    expect(resolveAgent("nope", AGENTS)).toMatchObject({
      ok: false,
      reason: "unknown",
    });
  });

  it("reports a known-but-off-PATH id as unavailable (conflict)", () => {
    expect(resolveAgent("claude", AGENTS)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("defaults to the first available agent when no id is given", () => {
    const r = resolveAgent(undefined, AGENTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.agent.id).toBe("codex");
  });

  it("reports none-available when no id is given and nothing is on PATH", () => {
    expect(resolveAgent(undefined, [status("claude", false)])).toMatchObject({
      ok: false,
      reason: "none-available",
    });
  });
});
