/** Typed judgments over caller-supplied evidence. No tools, text generation, or writes. */
export type DecisionQuestion =
  | { kind: "choice"; instructions: string; options: Record<string, string> }
  | { kind: "boolean"; instructions: string; yes: string; no: string }
  | { kind: "score"; instructions: string; levels: string[] };

export type DecisionRequest = {
  state: unknown;
  questions: Record<string, DecisionQuestion>;
};
export type DecisionAnswer =
  | { kind: "choice"; value: string; probabilities?: Record<string, number>; confidence?: number }
  | { kind: "boolean"; probability: number }
  | { kind: "score"; value: number; probabilities?: Record<string, number>; confidence?: number };
export type DecisionFailure = "cancelled" | "timeout" | "unavailable" | "authentication" |
  "rate-limit" | "provider-error" | "network-error" | "invalid-response" | "input-limit";
export type DecisionUsage = { inputTokens: number; outputTokens: number };
export type DecisionResult = {
  durationMs: number;
  requests: number;
  usage?: DecisionUsage;
} & (
  | { ok: true; model: string; answers: Record<string, DecisionAnswer> }
  | { ok: false; reason: DecisionFailure }
);
export interface DecisionProvider {
  readonly id: string;
  readonly model: string;
  evaluate(request: DecisionRequest, options?: { signal?: AbortSignal }): Promise<DecisionResult>;
}
