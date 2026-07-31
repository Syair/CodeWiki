import type { Agent, AgentResult, AgentUsage } from "./agent";
import {
  createRepositoryToolExecutor,
  DEEPSEEK_REPOSITORY_TOOLS,
  type RepositoryToolExecutor,
} from "./repository-tools";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const MAX_TOOL_ROUNDS = 24;
const MAX_OUTPUT_TOKENS = 64_000;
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

export type DeepSeekAgentSpec = {
  apiKey: string;
  model?: string;
  effort?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  createTools?: (cwd: string) => RepositoryToolExecutor;
  sleep?: (milliseconds: number) => Promise<void>;
};

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addUsage(total: AgentUsage, usage: DeepSeekChatResponse["usage"]): void {
  total.inputTokens += number(usage?.prompt_tokens);
  total.outputTokens += number(usage?.completion_tokens);
  total.cachedInputTokens =
    (total.cachedInputTokens ?? 0) + number(usage?.prompt_cache_hit_tokens);
  total.reasoningTokens =
    (total.reasoningTokens ?? 0) +
    number(usage?.completion_tokens_details?.reasoning_tokens);
}

function toolCalls(message: DeepSeekAssistantMessage): DeepSeekToolCall[] {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.filter(
    (item): item is DeepSeekToolCall =>
      Boolean(item) && typeof item === "object" && (item as DeepSeekToolCall).type === "function",
  );
}

function providerError(status: number, detail?: string): string {
  const base =
    status === 400
      ? "DeepSeek rejected the request format."
      : status === 401
        ? "DeepSeek authentication failed. Check DEEPSEEK_API_KEY."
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

/**
 * Native DeepSeek Chat Completions adapter. It preserves the Agent port's
 * one-shot text result while internally running a bounded, read-only repository
 * function loop. Thinking-mode assistant messages are replayed intact between
 * tool rounds, as required by DeepSeek's documented protocol.
 */
export function createDeepSeekAgent(spec: DeepSeekAgentSpec): Agent {
  if (!spec.apiKey.trim()) throw new Error("DEEPSEEK_API_KEY is not configured");
  const model = spec.model ?? "deepseek-v4-flash";
  const fetchImpl = spec.fetchImpl ?? fetch;
  const makeTools = spec.createTools ?? createRepositoryToolExecutor;
  const sleep =
    spec.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const endpoint = `${(spec.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "")}/chat/completions`;

  return {
    id: "deepseek",
    version: null,
    model,
    effort: spec.effort ?? null,
    async invoke(prompt, opts = {}): Promise<AgentResult> {
      if (opts.signal?.aborted) return { stdout: "", stderr: "", code: 143 };
      const cwd = opts.cwd ?? process.cwd();
      const tools = makeTools(cwd);
      const messages: unknown[] = [
        {
          role: "system",
          content:
            "You are CodeWiki's repository-reading Agent. Use the provided read-only repository tools to verify every code claim and citation. Never invent a path or symbol. Return only the output requested by the user prompt.",
        },
        { role: "user", content: prompt },
      ];
      const usage: AgentUsage = { inputTokens: 0, outputTokens: 0 };
      let hasMeasuredUsage = false;
      const failure = (stderr: string, code = 1): AgentResult => ({
        stdout: "",
        stderr,
        code,
        ...(hasMeasuredUsage ? { usage } : {}),
      });

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const body = {
          model,
          messages,
          tools: DEEPSEEK_REPOSITORY_TOOLS,
          tool_choice: "auto",
          thinking: { type: "enabled" },
          max_tokens: MAX_OUTPUT_TOKENS,
          ...(spec.effort ? { reasoning_effort: spec.effort } : {}),
        };

        let response: Response | null = null;
        let networkError: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            response = await fetchImpl(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${spec.apiKey}`,
              },
              body: JSON.stringify(body),
              signal: opts.signal,
            });
            if (!TRANSIENT_STATUSES.has(response.status) || response.ok || attempt === 2) {
              break;
            }
            await sleep(attempt === 0 ? 250 : 750);
          } catch (error) {
            if (opts.signal?.aborted || (error as Error).name === "AbortError") {
              return failure("", 143);
            }
            networkError = error;
            if (attempt === 2) break;
            await sleep(attempt === 0 ? 250 : 750);
          }
        }

        if (!response) {
          const message =
            networkError instanceof Error ? networkError.message : String(networkError);
          return failure(`DeepSeek request could not be completed: ${message}`);
        }
        if (!response.ok) {
          return failure(providerError(response.status, await errorDetail(response)));
        }

        let payload: DeepSeekChatResponse;
        try {
          payload = (await response.json()) as DeepSeekChatResponse;
        } catch {
          return failure("DeepSeek returned invalid JSON.");
        }
        if (payload.usage) {
          addUsage(usage, payload.usage);
          hasMeasuredUsage = true;
        }
        if (payload.error) {
          return failure("DeepSeek returned a failed response.");
        }

        const choice = payload.choices?.[0];
        const message = choice?.message;
        if (!choice || !message) {
          return failure("DeepSeek returned no response choice.");
        }
        if (choice.finish_reason === "length") {
          return failure("DeepSeek reached its output-token limit.");
        }
        if (choice.finish_reason === "content_filter") {
          return failure("DeepSeek filtered the response content.");
        }
        if (choice.finish_reason === "insufficient_system_resource") {
          return failure("DeepSeek had insufficient inference capacity.");
        }

        const calls = toolCalls(message);
        if (calls.length === 0) {
          if (typeof message.content !== "string" || !message.content) {
            return failure("DeepSeek completed without a final text response.");
          }
          opts.onChunk?.(message.content);
          return {
            stdout: message.content,
            stderr: "",
            code: 0,
            ...(hasMeasuredUsage ? { usage } : {}),
          };
        }

        messages.push({
          role: "assistant",
          content: typeof message.content === "string" ? message.content : null,
          ...(typeof message.reasoning_content === "string"
            ? { reasoning_content: message.reasoning_content }
            : {}),
          tool_calls: calls,
        });
        for (const call of calls) {
          if (
            typeof call.id !== "string" ||
            typeof call.function?.name !== "string" ||
            typeof call.function.arguments !== "string"
          ) {
            return failure("DeepSeek returned a malformed function call.");
          }
          let content: string;
          try {
            content = await tools.execute(call.function.name, call.function.arguments);
          } catch {
            return failure("CodeWiki could not execute a DeepSeek repository tool.");
          }
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }
      }

      return failure(`DeepSeek exceeded the ${MAX_TOOL_ROUNDS}-round repository tool limit.`);
    },
  };
}
