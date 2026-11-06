import { describe, expect, it, vi } from "vitest";
import type { DecisionProvider, DecisionRequest, DecisionResult } from "@/lib/decisions/provider";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import type { AliasPair, FrontierEntry } from "./handoff-frontier";
import { resolveFrontierAliases } from "./frontier-update";
import { createFakeAgent } from "@/test/agents";

const endpoint = (id: string, direction: FrontierEntry["direction"]): FrontierEntry => ({
  id, direction, kind: "http", key: direction === "emit" ? "POST /orders" : "POST /orders (submit)",
  sourceSliceId: id, sourceAreaIds: [id], citedPaths: [`src/${id}.ts`], evidenceFingerprint: "h",
  counterpartCandidates: [], state: "unmatched", lastObservedRun: "r", observedRuns: 1,
});
const pairs: AliasPair[] = [{ a: endpoint("a", "emit"), b: endpoint("b", "consume") }];
const settings = (mode: "shadow" | "active") => ({ ...DEFAULT_DECISION_SETTINGS,
  tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, frontierAlias: mode } });
const agent = (same = false) => createFakeAgent({ respond: JSON.stringify({ matches: [{ pair: 0, same }] }) });
function provider(value: string, confidence = 0.999): DecisionProvider {
  return { id: "typesafe", model: "jev-1.13.0", evaluate: vi.fn(async (request: DecisionRequest): Promise<DecisionResult> => ({
    ok: true, model: "jev-1.13.0", requests: 1, durationMs: 1,
    answers: Object.fromEntries(Object.keys(request.questions).map((id) => [id,
      { kind: "choice", value, confidence, probabilities: { [value]: 0.999 } }])),
  })) };
}

describe("Planning frontier decision pilot", () => {
  it("keeps the original match in shadow, with separate raw/gated comparison and baseline identity", async () => {
    const baseline = { ...agent(true), model: "gpt-5.6-sol", effort: "medium" };
    const record = vi.fn(async () => {});
    expect(await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("shadow"),
      provider: provider("different"), record })).toEqual([{ aId: "a", bId: "b" }]);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "shadow", compared: 1,
      disagreements: 1, rawCompared: 1, rawDisagreements: 1, avoidedAgentCalls: 0,
      baseline: "completed", baselineModel: "gpt-5.6-sol", baselineEffort: "medium" }));
  });
  it.each(["same", "different"])("active %s avoids the Agent only when the whole batch passes", async (value) => {
    const baseline = agent(); const record = vi.fn(async () => {});
    const result = await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("active"), provider: provider(value), record });
    expect(result).toEqual(value === "same" ? [{ aId: "a", bId: "b" }] : []);
    expect(baseline.calls).toHaveLength(0);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ avoidedAgentCalls: 1, baseline: "not-run" }));
  });
  it.each([["insufficient_evidence", 0.999], ["same", 0.2], ["same", 2]])("retains the Agent for %s at %s", async (value, confidence) => {
    const baseline = agent(false);
    expect(await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("active"),
      provider: provider(String(value), Number(confidence)), record: async () => {} })).toEqual([]);
    expect(baseline.calls).toHaveLength(1);
  });
  it("does not send an oversized alias batch to either model", async () => {
    const baseline = agent(); const engine = provider("same");
    expect(await resolveFrontierAliases({ cwd: process.cwd(), pairs: Array.from({ length: 9 }, () => pairs[0]), agent: baseline,
      decisionSettings: settings("active"), provider: engine })).toEqual([]);
    expect(baseline.calls).toHaveLength(0); expect(engine.evaluate).not.toHaveBeenCalled();
  });
  it("does not launch a fallback after cancellation", async () => {
    const controller = new AbortController(); const baseline = agent(true); const engine = provider("same");
    engine.evaluate = async () => { controller.abort(); return { ok: false, reason: "cancelled", requests: 0, durationMs: 0 }; };
    expect(await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("active"),
      signal: controller.signal, provider: engine, record: async () => {} })).toEqual([]);
    expect(baseline.calls).toHaveLength(0);
  });
  it("does not treat a failed baseline as negative ground truth", async () => {
    const baseline = createFakeAgent({ respond: { stdout: "", stderr: "failed", code: 1 } });
    const record = vi.fn(async () => {});
    await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("shadow"), provider: provider("same"), record });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ baseline: "failed", compared: 0, disagreements: 0 }));
  });
  it("falls back for missing credentials and ignores telemetry failure", async () => {
    expect(await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: agent(true), decisionSettings: settings("active"), provider: null,
      record: async () => { throw new Error("disk full"); } })).toEqual([{ aId: "a", bId: "b" }]);
  });
  it("enabling a different task cannot invoke Frontier's provider", async () => {
    const engine = provider("same");
    await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: agent(false), decisionSettings: { ...DEFAULT_DECISION_SETTINGS,
      tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, scoutContext: "active" } }, provider: engine });
    expect(engine.evaluate).not.toHaveBeenCalled();
  });
  it("rejects incomplete baseline verdicts rather than counting omissions as false", async () => {
    const baseline = createFakeAgent({ respond: JSON.stringify({ matches: [] }) }); const record = vi.fn(async () => {});
    await resolveFrontierAliases({ cwd: process.cwd(), pairs, agent: baseline, decisionSettings: settings("shadow"), provider: provider("different"), record });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ baseline: "failed", compared: 0 }));
  });
});
