/**
 * A scripted {@link ModelAdapter} (COD-206): drives the native runtime through
 * any path deterministically, with no network. Tests, and benchmark dry runs
 * of a runtime policy, use it the way `createFakeAgent` stands in for an Agent.
 */

import type { ModelAdapter, ModelTurnOutcome, ModelTurnRequest, RuntimeToolCall } from "./contract";

export type ScriptedTurn =
  | ModelTurnOutcome
  | ((request: ModelTurnRequest, index: number) => ModelTurnOutcome | Promise<ModelTurnOutcome>);

type ModelResponse = Extract<ModelTurnOutcome, { kind: "response" }>;

export type ScriptedModel = ModelAdapter & {
  /** Every request the runtime made, in order. */
  readonly requests: ModelTurnRequest[];
};

/** A plain answer. */
export function answer(
  content: string,
  usage?: { inputTokens: number; outputTokens: number },
): ModelResponse {
  return { kind: "response", content, toolCalls: [], finish: "stop", ...(usage ? { usage } : {}) };
}

/** A turn that calls tools; `null` marks a call in an unusable shape. */
export function callTools(...calls: (RuntimeToolCall | null)[]): ModelResponse {
  return { kind: "response", content: null, toolCalls: calls, finish: "tool-calls" };
}

/**
 * Replays `turns` in order, one per request. Running out is an error: a test
 * that drove the runtime further than it scripted should fail loudly.
 */
export function createScriptedModel(
  turns: readonly ScriptedTurn[],
  opts: { label?: string; model?: string } = {},
): ScriptedModel {
  const requests: ModelTurnRequest[] = [];
  return {
    label: opts.label ?? "Scripted",
    model: opts.model ?? "scripted-model",
    requests,
    async turn(request) {
      const index = requests.length;
      // A snapshot: the runtime keeps appending to its own array.
      requests.push({ ...request, messages: [...request.messages] });
      if (request.signal?.aborted) return { kind: "cancelled" };
      const turn = turns[index];
      if (turn === undefined) {
        throw new Error(`createScriptedModel: no scripted turn for request #${index + 1}`);
      }
      return typeof turn === "function" ? turn(request, index) : turn;
    },
  };
}
