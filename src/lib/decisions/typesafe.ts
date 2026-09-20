import { z } from "zod";
import { acquireAgentCapacity } from "@/lib/agents/capacity";
import type { DecisionAnswer, DecisionProvider, DecisionRequest, DecisionResult } from "./provider";

const probability = z.number().min(0).max(1);
const distribution = z.record(z.string(), probability);
const responseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), z.discriminatedUnion("type", [
    z.object({ type: z.literal("choice"), choice: z.string(), probabilities: distribution, confidence: probability }),
    z.object({ type: z.literal("score"), score: z.number(), probabilities: distribution, confidence: probability }),
    z.object({ type: z.literal("noul"), noul: probability }),
  ])),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

/** Translate only at the adapter boundary; business rules never speak Noul. */
export function typeSafePayload(request: DecisionRequest, model: string) {
  return {
    model, state: request.state,
    questions: Object.fromEntries(Object.entries(request.questions).map(([id, question]) => [id,
      question.kind === "boolean"
        ? { type: "noul", instructions: question.instructions, criteria: { true: question.yes, false: question.no } }
        : { type: question.kind, instructions: question.instructions,
            criteria: question.kind === "choice" ? question.options : question.levels },
    ])),
  };
}

export function createTypeSafeProvider(input: {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): DecisionProvider {
  return {
    id: "typesafe", model: input.model,
    async evaluate(request, options = {}): Promise<DecisionResult> {
      const started = Date.now();
      let requests = 0;
      let release: (() => void) | undefined;
      const timer = new AbortController();
      const timeout = setTimeout(() => timer.abort(), input.timeoutMs ?? 3_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timer.signal]) : timer.signal;
      const meta = () => ({ durationMs: Date.now() - started, requests });
      try {
        if (options.signal?.aborted) return { ok: false, reason: "cancelled", ...meta() };
        const entries = Object.entries(request.questions);
        // Conservative byte caps keep even multilingual evidence comfortably bounded.
        const wire = typeSafePayload(request, input.model);
        const payload = JSON.stringify(wire);
        const stateBytes = Buffer.byteLength(JSON.stringify(request.state));
        const largestQuestionBytes = Math.max(0, ...Object.values(wire.questions).map((q) => Buffer.byteLength(JSON.stringify(q))));
        if (!entries.length || entries.length > 128 || Buffer.byteLength(payload) > 48_000 ||
          stateBytes > 20_000 || stateBytes + largestQuestionBytes > 28_000 || entries.some(([, q]) =>
            !q.instructions || (q.kind === "choice" && (Object.keys(q.options).length < 2 || Object.keys(q.options).length > 255)) ||
            (q.kind === "score" && (q.levels.length < 2 || q.levels.length > 10)))) {
          return { ok: false, reason: "input-limit", ...meta() };
        }
        release = await acquireAgentCapacity({ key: "decision:typesafe", limit: 4, signal });
        requests++;
        // One attempt: the accelerator must yield promptly to the existing path.
        const response = await (input.fetchImpl ?? fetch)("https://api.typesafe.ai/v1/systemone", {
          method: "POST", redirect: "error", signal,
          headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
          body: payload,
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { ok: false, reason: response.status === 401 || response.status === 403 ? "authentication"
            : response.status === 429 || response.status === 529 ? "rate-limit" : "provider-error", ...meta() };
        }
        let body: unknown;
        try { body = await response.json(); }
        catch {
          return { ok: false, reason: signal.aborted ? (options.signal?.aborted ? "cancelled" : "timeout") : "invalid-response", ...meta() };
        }
        const parsed = responseSchema.safeParse(body);
        if (!parsed.success || parsed.data.model !== input.model) {
          return { ok: false, reason: "invalid-response", ...meta() };
        }
        const data = parsed.data;
        const usage = { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens };
        const invalid = (): DecisionResult => ({ ok: false, reason: "invalid-response", usage, ...meta() });
        if (Object.keys(data.answers).length !== entries.length) return invalid();
        const answers: Record<string, DecisionAnswer> = {};
        for (const [id, question] of entries) {
          const answer = data.answers[id];
          if (!answer) return invalid();
          if (question.kind === "boolean") {
            if (answer.type !== "noul") return invalid();
            answers[id] = { kind: "boolean", probability: answer.noul };
          } else {
            if (answer.type !== question.kind) return invalid();
            const keys = question.kind === "choice" ? Object.keys(question.options) : question.levels.map((_, i) => String(i));
            const probabilities = answer.probabilities;
            if (Object.keys(probabilities).length !== keys.length || keys.some((key) => !Object.hasOwn(probabilities, key)) ||
              Math.abs(Object.values(probabilities).reduce((a, b) => a + b, 0) - 1) > 0.01) return invalid();
            if (answer.type === "choice") {
              if (!keys.includes(answer.choice) || keys.some((key) => probabilities[key] > probabilities[answer.choice] + 1e-6)) return invalid();
              answers[id] = { kind: "choice", value: answer.choice, probabilities, confidence: answer.confidence };
            } else {
              const expectation = keys.reduce((sum, key) => sum + Number(key) * probabilities[key], 0);
              if (Math.abs(answer.score - expectation) > 0.02) return invalid();
              answers[id] = { kind: "score", value: answer.score, probabilities, confidence: answer.confidence };
            }
          }
        }
        if (signal.aborted) return { ok: false, reason: options.signal?.aborted ? "cancelled" : "timeout", usage, ...meta() };
        return { ok: true, model: data.model, answers, usage, ...meta() };
      } catch {
        return { ok: false, reason: options.signal?.aborted ? "cancelled" : timer.signal.aborted ? "timeout" : "network-error", ...meta() };
      } finally {
        clearTimeout(timeout);
        release?.();
      }
    },
  };
}
