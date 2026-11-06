import type { AgentUsage } from "./agent";
import type { AgentCatalogEntry } from "./catalog";
import {
  createRepositoryToolExecutor,
  repositoryToolsFor,
  type RepositoryToolExecutor,
  type RepositoryToolSet,
} from "./repository-tools";
import type {
  ModelAdapter,
  ModelFinish,
  ModelTurnOutcome,
  ModelTurnRequest,
  RuntimeMessage,
  RuntimeToolCall,
} from "./runtime/contract";
import { createNativeAgent, type NativeAgent } from "./runtime/native-agent";
import { DEFAULT_RUNTIME_POLICY, type NativeRuntimePolicy } from "./runtime/policy";

/**
 * The frozen baseline's tool-round budget, kept as an export for tests that
 * exercise the exhaustion path (ADR-0042/0043). The runtime reads it from
 * {@link DEFAULT_RUNTIME_POLICY}, which is where to change it.
 */
export const MAX_TOOL_ROUNDS = DEFAULT_RUNTIME_POLICY.maxToolRounds;
const TRANSIENT_STATUSES = new Set([429, 500, 503]);

type DeepSeekToolCall = {
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
};

type DeepSeekAssistantMessage = {
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
};

type DeepSeekChatResponse = {
  choices?: Array<{
    finish_reason?: unknown;
    message?: DeepSeekAssistantMessage;
  }>;
  error?: unknown;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_cache_hit_tokens?: unknown;
    completion_tokens_details?: { reasoning_tokens?: unknown };
  };
};

/**
 * What a DeepSeek assistant turn must replay verbatim on the next request:
 * thinking mode requires `reasoning_content` back, and the tool calls go back
 * exactly as the provider sent them.
 */
type DeepSeekTurnState = {
  reasoning_content?: string;
  tool_calls: DeepSeekToolCall[];
};

export type DeepSeekAgentSpec = {
  apiKey: string;
  /** Where the API is and which variable holds its key: the catalog entry's. */
  api: Pick<NonNullable<AgentCatalogEntry["api"]>, "baseUrl" | "credentialEnv">;
  /** An allowlisted catalog model; resolution supplies the default. */
  model: string;
  effort?: string;
  fetchImpl?: typeof fetch;
  createTools?: (cwd: string, scope?: readonly string[]) => RepositoryToolExecutor;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Runtime limits; omitted fields keep the frozen baseline's (COD-206). */
  policy?: Partial<NativeRuntimePolicy>;
  /** The repository tools declared; omitted, the frozen baseline set (COD-211). */
  repositoryTools?: RepositoryToolSet;
};

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function usageOf(usage: NonNullable<DeepSeekChatResponse["usage"]>): AgentUsage {
  return {
    inputTokens: number(usage.prompt_tokens),
    outputTokens: number(usage.completion_tokens),
    cachedInputTokens: number(usage.prompt_cache_hit_tokens),
    reasoningTokens: number(usage.completion_tokens_details?.reasoning_tokens),
  };
}

function finishOf(reason: unknown): ModelFinish {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool-calls";
    case "length":
      return "length";
    case "content_filter":
      return "content-filter";
    default:
      return "other";
  }
}

function functionCalls(message: DeepSeekAssistantMessage): DeepSeekToolCall[] {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.filter(
    (item): item is DeepSeekToolCall =>
      Boolean(item) && typeof item === "object" && (item as DeepSeekToolCall).type === "function",
  );
}

/** A provider call the runtime can dispatch, or null when its shape is unusable. */
function runtimeCall(call: DeepSeekToolCall): RuntimeToolCall | null {
  if (
    typeof call.id !== "string" ||
    typeof call.function?.name !== "string" ||
    typeof call.function.arguments !== "string"
  ) {
    return null;
  }
  return { id: call.id, name: call.function.name, arguments: call.function.arguments };
}

function providerError(status: number, credentialEnv: string, detail?: string): string {
  const base =
    status === 400
      ? "DeepSeek rejected the request format."
      : status === 401
        ? `DeepSeek authentication failed. Check ${credentialEnv}.`
        : status === 402
          ? "DeepSeek account balance is insufficient."
          : status === 422
            ? "DeepSeek rejected one or more request parameters."
            : status === 429
              ? "DeepSeek rate or concurrency limit was reached."
              : status === 500 || status === 503
                ? "DeepSeek is temporarily unavailable."
                : `DeepSeek request failed with HTTP ${status}.`;
  return detail ? `${base} ${detail.slice(0, 500)}` : base;
}

/**
 * A successful response's body, or null when it could not be read as JSON — a
 * truncated or corrupted transfer, which is transient (COD-213). An abort while
 * reading is rethrown so cancellation stays cancellation.
 */
async function readPayload(response: Response): Promise<DeepSeekChatResponse | null> {
  try {
    return (await response.json()) as DeepSeekChatResponse;
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    return null;
  }
}

async function errorDetail(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    const error = body.error;
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string") return message;
    }
  } catch {
    // Provider bodies are advisory diagnostics only.
  }
  return undefined;
}

/** The runtime's conversation in DeepSeek's Chat Completions shape. */
function wireMessages(messages: readonly RuntimeMessage[]): unknown[] {
  return messages.map((message) => {
    switch (message.role) {
      case "system":
      case "user":
        return { role: message.role, content: message.content };
      case "tool":
        return { role: "tool", tool_call_id: message.callId, content: message.content };
      case "assistant": {
        const state = message.providerState as DeepSeekTurnState | undefined;
        return {
          role: "assistant",
          content: message.content,
          ...(state?.reasoning_content !== undefined
            ? { reasoning_content: state.reasoning_content }
            : {}),
          tool_calls:
            state?.tool_calls ??
            message.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
        };
      }
    }
  });
}

/**
 * DeepSeek Chat Completions as a {@link ModelAdapter} (COD-206): one request
 * per turn, classified. Authentication, the wire format, thinking mode and the
 * effort parameter live here; the tool loop, budgets and retries live in the
 * native runtime.
 */
export function createDeepSeekModel(spec: DeepSeekAgentSpec): ModelAdapter {
  if (!spec.apiKey.trim()) throw new Error(`${spec.api.credentialEnv} is not configured`);
  const { model } = spec;
  const fetchImpl = spec.fetchImpl ?? fetch;
  const endpoint = `${spec.api.baseUrl.replace(/\/$/, "")}/chat/completions`;

  return {
    label: "DeepSeek",
    model,
    async turn(request: ModelTurnRequest): Promise<ModelTurnOutcome> {
      const body = {
        model,
        messages: wireMessages(request.messages),
        ...(request.tools
          ? { tools: request.tools, tool_choice: request.toolChoice }
          : {}),
        // Effort `none` turns thinking mode off; any other effort is a
        // reasoning depth within it.
        thinking: { type: spec.effort === "none" ? "disabled" : "enabled" },
        max_tokens: request.maxOutputTokens,
        ...(spec.effort && spec.effort !== "none" ? { reasoning_effort: spec.effort } : {}),
      };

      let payload: DeepSeekChatResponse | null;
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${spec.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: request.signal,
        });
        if (!response.ok) {
          const message = providerError(response.status, spec.api.credentialEnv, await errorDetail(response));
          if (!TRANSIENT_STATUSES.has(response.status)) {
            return { kind: "failure", reason: "provider-error", message };
          }
          return {
            kind: "transient",
            cause: response.status === 429 ? "rate-limit" : "unavailable",
            message,
          };
        }
        payload = await readPayload(response);
      } catch (error) {
        if (request.signal?.aborted || (error as Error).name === "AbortError") {
          return { kind: "cancelled" };
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          kind: "transient",
          cause: "network",
          message: `DeepSeek request could not be completed: ${message}`,
        };
      }

      if (payload === null) {
        return { kind: "transient", cause: "malformed-body", message: "DeepSeek returned invalid JSON." };
      }
      const usage = payload.usage ? usageOf(payload.usage) : undefined;
      const measured = usage ? { usage } : {};
      if (payload.error) {
        return {
          kind: "failure",
          reason: "provider-error",
          message: "DeepSeek returned a failed response.",
          responded: true,
          ...measured,
        };
      }
      const choice = payload.choices?.[0];
      const message = choice?.message;
      if (!choice || !message) {
        return {
          kind: "failure",
          reason: "malformed-response",
          message: "DeepSeek returned no response choice.",
          responded: true,
          ...measured,
        };
      }
      if (choice.finish_reason === "insufficient_system_resource") {
        return {
          kind: "transient",
          cause: "capacity",
          message: "DeepSeek had insufficient inference capacity.",
          ...measured,
        };
      }

      const calls = functionCalls(message);
      const state: DeepSeekTurnState = {
        ...(typeof message.reasoning_content === "string"
          ? { reasoning_content: message.reasoning_content }
          : {}),
        tool_calls: calls,
      };
      return {
        kind: "response",
        content: typeof message.content === "string" ? message.content : null,
        toolCalls: calls.map(runtimeCall),
        finish: finishOf(choice.finish_reason),
        ...measured,
        providerState: state,
      };
    },
  };
}

/**
 * The native DeepSeek Agent: the DeepSeek model adapter driven by CodeWiki's
 * native runtime over the bounded, read-only repository tools (ADR-0042). It
 * preserves the Agent port's one-shot text result. Thinking-mode assistant
 * turns are replayed intact between tool rounds, as DeepSeek's protocol
 * requires.
 */
export function createDeepSeekAgent(spec: DeepSeekAgentSpec): NativeAgent {
  const toolSet = spec.repositoryTools ?? "baseline";
  return createNativeAgent({
    id: "deepseek",
    adapter: createDeepSeekModel(spec),
    effort: spec.effort ?? null,
    ...(spec.policy ? { policy: spec.policy } : {}),
    repositoryTools: repositoryToolsFor(toolSet),
    createTools:
      spec.createTools ??
      ((cwd: string, scope?: readonly string[]) =>
        createRepositoryToolExecutor(cwd, undefined, scope, toolSet)),
    ...(spec.sleep ? { sleep: spec.sleep } : {}),
  });
}
