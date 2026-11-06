/**
 * Test doubles for the Agent port and the native runtime's model seam: an
 * Agent that replays scripted results with no process or PATH, and a
 * ModelAdapter (COD-206) that drives the native runtime through any path
 * deterministically, with no network.
 */

import type { Agent, AgentInvokeOptions, AgentResult } from "@/lib/agents/agent";
import { CANCELLED_EXIT_CODE } from "@/lib/agents/cancellation";
import type {
  ModelAdapter,
  ModelTurnOutcome,
  ModelTurnRequest,
  RuntimeToolCall,
} from "@/lib/agents/runtime/contract";

/** A scripted response: a full result, or a bare string (⇒ `{ stdout, code 0 }`). */
export type FakeResponse = string | Partial<AgentResult>;

export type FakeAgentSpec = {
  id?: string;
  version?: string | null;
  /** Tool-channel capability to report; defaults to "api" so toolset callers
   * exercise their full path under the fake. */
  toolChannel?: "api" | "mcp" | null;
  /**
   * What each invocation returns:
   *   - a single {@link FakeResponse} reused for every call,
   *   - an array consumed FIFO (one entry per call; throws once exhausted),
   *   - or `(prompt, callIndex) => FakeResponse`.
   */
  respond:
    | FakeResponse
    | FakeResponse[]
    | ((prompt: string, index: number) => FakeResponse);
};

export type FakeAgentCall = { prompt: string; opts: AgentInvokeOptions };

/** Test adapter: an {@link Agent} that records every call it received. */
export type FakeAgent = Agent & { readonly calls: FakeAgentCall[] };

function normalizeResponse(r: FakeResponse): AgentResult {
  if (typeof r === "string") return { stdout: r, stderr: "", code: 0 };
  return {
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    code: r.code ?? 0,
    ...(r.usage ? { usage: r.usage } : {}),
    ...(r.invocation ? { invocation: r.invocation } : {}),
  };
}

/**
 * Test adapter for the Agent port — no process, no PATH. Streams `stdout` to
 * `onChunk` (so progress consumers behave as with the real CLI) and honours an
 * aborted signal by reporting {@link CANCELLED_EXIT_CODE}, matching how
 * `collectAgentOutput` resolves a cancelled CLI run.
 */
export function createFakeAgent(spec: FakeAgentSpec): FakeAgent {
  const calls: FakeAgentCall[] = [];
  const { respond } = spec;
  const queue = Array.isArray(respond) ? [...respond] : null;
  let index = 0;

  return {
    id: spec.id ?? "fake",
    version: spec.version === undefined ? "fake-1.0" : spec.version,
    model: null,
    effort: null,
    toolChannel: spec.toolChannel === undefined ? "api" : spec.toolChannel,
    calls,
    async invoke(prompt, opts = {}) {
      const i = index++;
      calls.push({ prompt, opts });

      let raw: FakeResponse;
      if (Array.isArray(respond)) {
        if (queue!.length === 0) {
          throw new Error(
            `createFakeAgent: no scripted response for call #${i + 1}`,
          );
        }
        raw = queue!.shift()!;
      } else if (typeof respond === "function") {
        raw = respond(prompt, i);
      } else {
        raw = respond;
      }

      const result = normalizeResponse(raw);
      // Stream first so a test that aborts from inside onChunk (the cancel
      // pattern) is observed before we map the abort to the cancel code.
      if (result.stdout && opts.onChunk) opts.onChunk(result.stdout);
      if (opts.signal?.aborted) {
        return { stdout: result.stdout, stderr: result.stderr, code: CANCELLED_EXIT_CODE };
      }
      return result;
    },
  };
}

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
