import { describe, expect, it, vi } from "vitest";
import { reviewConsolidation } from "./consolidate-decisions";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import type { DecisionProvider, DecisionRequest, DecisionResult } from "@/lib/decisions/provider";
import type { EnrichedProposal, PageRef } from "./consolidate";

const page = (id: string): PageRef => ({ id, title: id, slug: id, url: `/wiki/${id}`, purpose: `Meaning of ${id}` });
const proposal: EnrichedProposal = { merges: [{ keep: page("keep"), dissolve: page("dissolve"), keepCategory: null, dissolveCategory: null,
  crossCategory: false, score: 0.8, sharedRefs: ["SECRET-SOURCE-PATH"] }], reparents: [] };
const settings = { ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, consolidation: "active" as const } };
const original = { ok: true as const, verdicts: [{ kind: "merge" as const, id: "dissolve", target: "keep", verdict: "flag" as const, reason: "Original reason" }] };
function provider(choice = "endorse", confidence = 0.99): DecisionProvider {
  return { id: "typesafe", model: "jev-1.13.0", evaluate: vi.fn(async (request: DecisionRequest): Promise<DecisionResult> => ({
    ok: true, model: "jev-1.13.0", requests: 1, durationMs: 1, usage: { inputTokens: 100, outputTokens: 2 },
    answers: Object.fromEntries(Object.keys(request.questions).map((key) => [key, { kind: "choice", value: choice, confidence, probabilities: { [choice]: 0.99 } }])),
  })) };
}
const record = vi.fn(async () => {});

describe("Consolidate decision pilot", () => {
  it("off preserves the original result without a provider call", async () => {
    const engine = provider(); const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings: DEFAULT_DECISION_SETTINGS, provider: engine, fallback, record });
    expect(result).toEqual(original); expect(engine.evaluate).not.toHaveBeenCalled(); expect(fallback).toHaveBeenCalledOnce();
  });
  it("Planning toggles do not reactivate Consolidate", async () => {
    const engine = provider(); const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings: { ...DEFAULT_DECISION_SETTINGS,
      tasks: { consolidation: "off", frontierAlias: "shadow", scoutContext: "active" } }, provider: engine, fallback, record });
    expect(result).toEqual(original); expect(engine.evaluate).not.toHaveBeenCalled(); expect(fallback).toHaveBeenCalledOnce();
  });
  it("active uses accepted judgments while preserving move identity and the meaning-only firewall", async () => {
    const engine = provider("inverted"); const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings, provider: engine, fallback, record });
    expect(result).toMatchObject({ ok: true, verdicts: [{ kind: "merge", id: "dissolve", target: "keep", verdict: "flag", reason: expect.stringContaining("narrower") }], decision: { outcome: "accelerated", avoidedAgentCalls: 1, requests: 1, inputTokens: 100 } });
    expect(fallback).not.toHaveBeenCalled();
    const sent = JSON.stringify(vi.mocked(engine.evaluate).mock.calls[0][0]);
    expect(sent).not.toContain("SECRET-SOURCE-PATH"); expect(sent).toContain("candidates.C0");
    expect(JSON.stringify(result.decision)).not.toContain("Meaning of");
  });
  it.each([["endorse", 0.3], ["insufficient_evidence", 0.99]] as const)("falls back for %s with confidence %s", async (choice, confidence) => {
    const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings, provider: provider(choice, confidence), fallback, record });
    expect(result).toMatchObject({ ...original, decision: { outcome: "fallback", reason: "uncertain", avoidedAgentCalls: 0 } });
    expect(fallback).toHaveBeenCalledOnce();
  });
  it("missing credentials fall back and report why", async () => {
    const result = await reviewConsolidation({ proposal, settings, provider: null, fallback: async () => original, record });
    expect(result).toMatchObject({ ...original, decision: { reason: "unavailable", requests: 0 } });
  });
  it("shadow keeps original verdicts and records disagreement without changing selection", async () => {
    const result = await reviewConsolidation({ proposal, settings: { ...settings, tasks: { ...settings.tasks, consolidation: "shadow" } }, provider: provider(), fallback: async () => original, record });
    expect(result).toMatchObject({ ...original, decision: { outcome: "shadow", compared: 1, disagreements: 1, avoidedAgentCalls: 0, baseline: "completed" } });
  });
  it("does not conceal a failed baseline in shadow mode", async () => {
    const result = await reviewConsolidation({ proposal, settings: { ...settings, tasks: { ...settings.tasks, consolidation: "shadow" } }, provider: provider(), fallback: async () => ({ ok: false, error: "agent failed" }), record });
    expect(result).toMatchObject({ ok: false, error: "agent failed", decision: { baseline: "failed", compared: 0 } });
  });
  it("provider errors yield to the original Agent", async () => {
    const engine = provider(); engine.evaluate = async () => ({ ok: false, reason: "rate-limit", durationMs: 1, requests: 1 });
    const result = await reviewConsolidation({ proposal, settings, provider: engine, fallback: async () => original, record });
    expect(result).toMatchObject({ ...original, decision: { reason: "rate-limit", requests: 1 } });
  });
  it("cancellation during evaluation never starts the fallback", async () => {
    const controller = new AbortController(); const engine = provider();
    engine.evaluate = async () => { controller.abort(); return { ok: false, reason: "cancelled", requests: 1, durationMs: 1 }; };
    const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings, provider: engine, fallback, record, signal: controller.signal });
    expect(result).toMatchObject({ ok: false, error: "Cancelled", decision: { outcome: "cancelled" } });
    expect(fallback).not.toHaveBeenCalled();
  });
  it("empty proposals do not invoke either reviewer or write a report", async () => {
    const fallback = vi.fn(async () => original); const engine = provider(); const write = vi.fn();
    expect(await reviewConsolidation({ proposal: { merges: [], reparents: [] }, settings, provider: engine, fallback, record: write })).toEqual({ ok: true, verdicts: [] });
    expect(engine.evaluate).not.toHaveBeenCalled(); expect(fallback).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  });
  it("does not lose a completed review if telemetry cannot be written", async () => {
    const result = await reviewConsolidation({ proposal, settings, provider: provider(), fallback: async () => original, record: async () => { throw new Error("disk"); } });
    expect(result.ok).toBe(true);
  });
});
