import { describe, expect, it, vi } from "vitest";
import { createTypeSafeProvider } from "./typesafe";
import type { DecisionRequest } from "./provider";

const request: DecisionRequest = { state: { text: "some evidence" }, questions: {
  pick: { kind: "choice", instructions: "Which option?", options: { yes: "Supported", no: "Unsupported" } },
  truth: { kind: "boolean", instructions: "Is this true?", yes: "True", no: "False" },
  rank: { kind: "score", instructions: "How relevant?", levels: ["Unrelated", "Related", "Direct"] },
} };
const body = () => ({ model: "jev-1.13.0", usage: { input_tokens: 123, output_tokens: 10 }, answers: {
  pick: { type: "choice", choice: "yes", probabilities: { yes: 0.98, no: 0.02 }, confidence: 0.94 },
  truth: { type: "noul", noul: 0.81 },
  rank: { type: "score", score: 1.8, probabilities: { "0": 0, "1": 0.2, "2": 0.8 }, confidence: 0.7 },
} });
const spec = { apiKey: "secret-must-not-leak", model: "jev-1.13.0" };

describe("TypeSafe decision adapter", () => {
  it("sends one batched typed request, pins the model, and normalizes all primitives", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(body()));
    const result = await createTypeSafeProvider({ ...spec, fetchImpl }).evaluate(request);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.typesafe.ai/v1/systemone");
    const init = fetchImpl.mock.calls[0][1]!;
    expect(init.redirect).toBe("error");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: spec.model, state: request.state,
      questions: { truth: { type: "noul", criteria: { true: "True", false: "False" } }, pick: { type: "choice" }, rank: { type: "score" } } });
    expect(result).toMatchObject({ ok: true, requests: 1, usage: { inputTokens: 123, outputTokens: 10 }, answers: {
      pick: { kind: "choice", value: "yes", confidence: 0.94 }, truth: { kind: "boolean", probability: 0.81 }, rank: { kind: "score", value: 1.8 },
    } });
    expect(JSON.stringify(result)).not.toContain(spec.apiKey);
  });
  it.each([401, 429, 529, 500])("redacts HTTP %s bodies and yields without retries", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(spec.apiKey, { status }));
    const result = await createTypeSafeProvider({ ...spec, fetchImpl }).evaluate(request);
    expect(result).toMatchObject({ ok: false, reason: status === 401 ? "authentication" : status === 500 ? "provider-error" : "rate-limit", requests: 1 });
    expect(JSON.stringify(result)).not.toContain(spec.apiKey);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it.each(["missing", "extra", "wrong-model", "wrong-options", "bad-sum", "bad-choice", "bad-score", "invalid-json"])("rejects %s responses", async (kind) => {
    const data = body();
    if (kind === "missing") delete (data.answers as Record<string, unknown>).truth;
    if (kind === "extra") Object.assign(data.answers, { extra: data.answers.truth });
    if (kind === "wrong-model") data.model = "jev-latest";
    if (kind === "wrong-options") data.answers.pick.probabilities = { maybe: 1 } as unknown as typeof data.answers.pick.probabilities;
    if (kind === "bad-sum") data.answers.pick.probabilities.yes = 0.5;
    if (kind === "bad-choice") data.answers.pick.choice = "no";
    if (kind === "bad-score") data.answers.rank.score = 99;
    const result = await createTypeSafeProvider({ ...spec, fetchImpl: async () => kind === "invalid-json" ? new Response("not json") : Response.json(data) }).evaluate(request);
    expect(result).toMatchObject({ ok: false, reason: "invalid-response" });
  });
  it("does not send oversized input", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await createTypeSafeProvider({ ...spec, fetchImpl }).evaluate({ ...request, state: "x".repeat(21_000) });
    expect(result).toMatchObject({ ok: false, reason: "input-limit", requests: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("distinguishes caller cancellation from a bounded request deadline", async () => {
    const fetchImpl: typeof fetch = async (_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const timed = await createTypeSafeProvider({ ...spec, fetchImpl, timeoutMs: 20 }).evaluate(request);
    expect(timed).toMatchObject({ ok: false, reason: "timeout", requests: 1 });
    const controller = new AbortController();
    controller.abort();
    const cancelled = await createTypeSafeProvider({ ...spec, fetchImpl }).evaluate(request, { signal: controller.signal });
    expect(cancelled).toMatchObject({ ok: false, reason: "cancelled", requests: 0 });
  });
});
