import { describe, expect, it, vi } from "vitest";
import { consolidationReviewStatus, reviewConsolidation } from "./consolidate-decisions";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import type { DecisionAnswer, DecisionProvider, DecisionRequest, DecisionResult } from "@/lib/decisions/provider";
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
  /** A provider whose reply is `reply` for the one-candidate proposal. */
  function replying(reply: (request: DecisionRequest) => Partial<Extract<DecisionResult, { ok: true }>>): DecisionProvider {
    const engine = provider();
    const base = engine.evaluate;
    engine.evaluate = async (request) => ({ ...(await base(request)), ...reply(request) } as DecisionResult);
    return engine;
  }
  const endorse = (fields: Omit<Extract<DecisionAnswer, { kind: "choice" }>, "kind" | "value">): Record<string, DecisionAnswer> =>
    ({ C0: { kind: "choice", value: "endorse", ...fields } });

  // The shared decision pass's gate (decisions/choices): a reply from another
  // model, or with other answer ids, is invalid; a confidence or probability
  // outside [0, 1] or not finite never clears the gate.
  it.each([
    ["a different model", () => ({ model: "jev-0.0.1" })],
    ["an extra answer id", (request: DecisionRequest) => ({ answers: { ...endorse({ confidence: 0.99, probabilities: { endorse: 0.99 } }),
      [`X${Object.keys(request.questions).length}`]: { kind: "choice" as const, value: "endorse", confidence: 0.99, probabilities: { endorse: 0.99 } } } })],
    ["a missing answer id", () => ({ answers: {} })],
  ] as const)("rejects a reply from %s as invalid and falls back", async (_label, reply) => {
    const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings, provider: replying(reply), fallback, record });
    expect(result).toMatchObject({ ...original, decision: { outcome: "fallback", reason: "invalid-response", avoidedAgentCalls: 0 } });
    expect(fallback).toHaveBeenCalledOnce();
  });
  it.each([
    ["confidence above 1", { confidence: 1.5, probabilities: { endorse: 0.99 } }],
    ["probability above 1", { confidence: 0.99, probabilities: { endorse: 7 } }],
    ["infinite confidence", { confidence: Infinity, probabilities: { endorse: 0.99 } }],
    ["NaN probability", { confidence: 0.99, probabilities: { endorse: NaN } }],
  ] as const)("does not accept an answer with %s", async (_label, fields) => {
    const fallback = vi.fn(async () => original);
    const result = await reviewConsolidation({ proposal, settings, provider: replying(() => ({ answers: endorse(fields) })), fallback, record });
    expect(result).toMatchObject({ ...original, decision: { outcome: "fallback", reason: "uncertain", accepted: 0 } });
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

/**
 * The Consolidate screen offers the decision review only when the review
 * itself would answer; these hold the status to the review's own outcome.
 */
describe("Consolidate decision review status", () => {
  it("reports off as a disabled shadow review", async () => {
    expect(await consolidationReviewStatus(DEFAULT_DECISION_SETTINGS, provider()))
      .toEqual({ enabled: false, mode: "shadow", available: false });
  });

  it("is available exactly when the review would ask the provider", async () => {
    const engine = provider("inverted");
    expect(await consolidationReviewStatus(settings, engine)).toEqual({ enabled: true, mode: "active", available: true });
    const result = await reviewConsolidation({ proposal, settings, provider: engine, fallback: async () => original, record });
    expect(result.decision?.outcome).toBe("accelerated");
  });

  it("is unavailable when the review would fall back to the Agent", async () => {
    // No key resolves a provider; a provider for another model has no gate here.
    const otherModel: DecisionProvider = { ...provider(), model: "jev-0.0.1" };
    for (const engine of [null, otherModel]) {
      expect(await consolidationReviewStatus(settings, engine)).toEqual({ enabled: true, mode: "active", available: false });
      const fallback = vi.fn(async () => original);
      await reviewConsolidation({ proposal, settings, provider: engine, fallback, record });
      expect(fallback).toHaveBeenCalledOnce();
    }
  });
});
