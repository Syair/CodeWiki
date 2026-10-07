import type {
  Agent,
  AgentInvocationTelemetry,
  AgentResult,
  AgentTerminalReason,
  AgentToolObservation,
  AgentTransientCause,
  AgentTraceEvent,
  AgentUsage,
} from "./agent";
import {
  createRepositoryToolExecutor,
  DEEPSEEK_REPOSITORY_TOOLS,
  observeRepositoryToolCall,
  observeToolResult,
  type RepositoryToolExecutor,
} from "./repository-tools";

/** Telemetry buckets repository-tool calls by these names; anything else —
 * e.g. a hallucinated tool name in a provider response — counts as "other"
 * so unbounded provider strings never enter persisted telemetry (COD-106). */
const KNOWN_TOOL_NAMES = new Set<string>(
  DEEPSEEK_REPOSITORY_TOOLS.map((tool) => tool.function.name),
);

const DEFAULT_BASE_URL = "https://api.deepseek.com";
/** Exported for tests that exercise the exhaustion path (ADR-0042/0043). */
export const MAX_TOOL_ROUNDS = 24;
const MAX_OUTPUT_TOKENS = 64_000;
const TRANSIENT_STATUSES = new Set([429, 500, 503]);
/** Requests one round may make: the first plus two transient retries. */
const ROUND_ATTEMPTS = 3;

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
  createTools?: (cwd: string, scope?: readonly string[]) => RepositoryToolExecutor;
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

/** One response's usage on its own, for the round's trace event. */
function roundUsage(usage: NonNullable<DeepSeekChatResponse["usage"]>): AgentUsage {
  return {
    inputTokens: number(usage.prompt_tokens),
    outputTokens: number(usage.completion_tokens),
    cachedInputTokens: number(usage.prompt_cache_hit_tokens),
    reasoningTokens: number(usage.completion_tokens_details?.reasoning_tokens),
  };
}

/** Finish reasons that end the invocation in a failure, whatever the message holds. */
const FAILED_FINISH = new Set(["length", "content_filter", "insufficient_system_resource"]);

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
  const makeTools =
    spec.createTools ??
    ((cwd: string, scope?: readonly string[]) =>
      createRepositoryToolExecutor(cwd, undefined, scope));
  const sleep =
    spec.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const endpoint = `${(spec.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "")}/chat/completions`;

  return {
    id: "deepseek",
    version: null,
    model,
    effort: spec.effort ?? null,
    toolChannel: "api",
    async invoke(prompt, opts = {}): Promise<AgentResult> {
      // Counts and sizes only — never content (COD-106).
      let apiRounds = 0;
      let retries = 0;
      let responseChars = 0;
      let toolResultChars = 0;
      const toolCallCounts: Record<string, number> = {};
      const invocation = (
        terminalReason: AgentTerminalReason,
        transientCause?: AgentTransientCause,
      ): AgentInvocationTelemetry => ({
        transport: "api",
        terminalReason,
        apiRounds,
        toolCalls: { ...toolCallCounts },
        retries,
        ...(transientCause ? { transientCause } : {}),
        requestChars: prompt.length,
        responseChars,
        toolResultChars,
      });
      // Trace events are observation (COD-209): a receiver that throws must
      // not end the invocation it is watching.
      const traced = opts.onTraceEvent;
      const emit = (event: () => AgentTraceEvent): void => {
        if (!traced) return;
        try {
          traced(event());
        } catch {
          // ignored — see above
        }
      };
      if (opts.signal?.aborted) {
        return { stdout: "", stderr: "", code: 143, invocation: invocation("cancelled") };
      }
      const cwd = opts.cwd ?? process.cwd();
      const policy = opts.repositoryAccess ?? { mode: "full" as const };
      // An injected toolset replaces the repository tools wholesale
      // (ADR-0052): its definitions are declared instead of the repository
      // set, its executor runs the calls, and `repositoryAccess` is not
      // consulted — the toolset is the access decision.
      const toolset = opts.toolset ?? null;
      const withRepository = !toolset && policy.mode !== "none";
      const withTools = Boolean(toolset) || withRepository;
      const definitions = toolset ? toolset.definitions : DEEPSEEK_REPOSITORY_TOOLS;
      const knownToolNames = toolset
        ? new Set(toolset.definitions.map((tool) => tool.function.name))
        : KNOWN_TOOL_NAMES;
      // Under `none` the executor is never constructed — a policy violation
      // would have nothing to execute against even if a tool call slipped in.
      const tools = toolset
        ? toolset
        : withRepository
          ? makeTools(cwd, policy.mode === "scoped" ? policy.paths : undefined)
          : null;
      const messages: unknown[] = [
        {
          role: "system",
          content: toolset
            ? (toolset.systemInstruction ??
              "You are CodeWiki's Agent. Use only the provided tools. Return only the output requested by the user prompt.")
            : withRepository
              ? "You are CodeWiki's repository-reading Agent. Use the provided read-only repository tools to verify every code claim and citation. Never invent a path or symbol. Return only the output requested by the user prompt."
              : "You are CodeWiki's Agent. The user prompt is self-contained; work only from its content. Return only the output requested by the user prompt.",
        },
        { role: "user", content: prompt },
      ];
      const usage: AgentUsage = { inputTokens: 0, outputTokens: 0 };
      let hasMeasuredUsage = false;
      const failure = (
        stderr: string,
        reason: AgentTerminalReason,
        code = 1,
        transientCause?: AgentTransientCause,
      ): AgentResult => ({
        stdout: "",
        stderr,
        code,
        ...(hasMeasuredUsage ? { usage } : {}),
        invocation: invocation(reason, transientCause),
      });

      // After MAX_TOOL_ROUNDS tool rounds, one final round runs with
      // `tool_choice: "none"` (tools stay declared — the transcript references
      // them) so the budget ends in a real answer or an explicit failure,
      // never another repository call. Under `none` there is exactly one
      // round and no tools field at all.
      const lastRound = withTools ? MAX_TOOL_ROUNDS : 0;
      for (let round = 0; round <= lastRound; round++) {
        const finalNoToolsRound = withTools && round === MAX_TOOL_ROUNDS;
        if (finalNoToolsRound) {
          messages.push({
            role: "user",
            content:
              "The repository tool budget is exhausted. Provide your final answer now, using only the evidence already collected.",
          });
        }
        const body = {
          model,
          messages,
          ...(withTools
            ? {
                tools: definitions,
                tool_choice: finalNoToolsRound ? "none" : "auto",
              }
            : {}),
          thinking: { type: "enabled" },
          max_tokens: MAX_OUTPUT_TOKENS,
          ...(spec.effort ? { reasoning_effort: spec.effort } : {}),
        };

        apiRounds += 1;
        const roundNumber = apiRounds;
        const roundStartedAt = Date.now();
        // One round, retried in place on any AgentTransientCause (COD-213).
        // A retry repeats the identical request: nothing about it was wrong.
        let payload: DeepSeekChatResponse | null = null;
        let cause: AgentTransientCause | null = null;
        let failedResponse: Response | null = null;
        let networkError: unknown = null;
        for (let attempt = 0; attempt < ROUND_ATTEMPTS; attempt++) {
          cause = null;
          try {
            const response = await fetchImpl(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${spec.apiKey}`,
              },
              body: JSON.stringify(body),
              signal: opts.signal,
            });
            if (!response.ok) {
              if (!TRANSIENT_STATUSES.has(response.status)) {
                return failure(
                  providerError(response.status, await errorDetail(response)),
                  "provider-error",
                );
              }
              failedResponse = response;
              cause = response.status === 429 ? "rate-limit" : "unavailable";
            } else {
              const parsed = await readPayload(response);
              if (parsed === null) {
                cause = "malformed-body";
              } else {
                // Usage is counted whether or not the round is kept: a
                // response the provider reported is a response it billed.
                if (parsed.usage) {
                  addUsage(usage, parsed.usage);
                  hasMeasuredUsage = true;
                }
                if (parsed.choices?.[0]?.finish_reason === "insufficient_system_resource") {
                  cause = "capacity";
                } else {
                  payload = parsed;
                }
              }
            }
          } catch (error) {
            if (opts.signal?.aborted || (error as Error).name === "AbortError") {
              return failure("", "cancelled", 143);
            }
            networkError = error;
            cause = "network";
          }
          if (cause === null || attempt === ROUND_ATTEMPTS - 1) break;
          const retrying = cause;
          emit(() => ({ kind: "retry", round: roundNumber, attempt: attempt + 1, cause: retrying }));
          retries += 1;
          await sleep(attempt === 0 ? 250 : 750);
        }

        if (payload === null) {
          // Retries ran out on a transient cause. The terminal reasons are the
          // ones these failures always had; `transientCause` is what tells the
          // pipeline that one more attempt, later, is worth making.
          const last = cause ?? "network";
          if (last === "network") {
            const message =
              networkError instanceof Error ? networkError.message : String(networkError);
            return failure(
              `DeepSeek request could not be completed: ${message}`,
              "network-error",
              1,
              last,
            );
          }
          if (last === "malformed-body") {
            return failure("DeepSeek returned invalid JSON.", "malformed-response", 1, last);
          }
          if (last === "capacity") {
            return failure(
              "DeepSeek had insufficient inference capacity.",
              "provider-capacity",
              1,
              last,
            );
          }
          return failure(
            providerError(
              failedResponse?.status ?? 503,
              failedResponse ? await errorDetail(failedResponse) : undefined,
            ),
            "provider-error",
            1,
            last,
          );
        }
        emit(() => {
          const choice = payload.choices?.[0];
          const calls = choice?.message ? toolCalls(choice.message) : [];
          const answered =
            calls.length === 0 &&
            !payload.error &&
            !FAILED_FINISH.has(String(choice?.finish_reason)) &&
            typeof choice?.message?.content === "string" &&
            choice.message.content !== "";
          return {
            kind: "round",
            round: roundNumber,
            latencyMs: Math.max(0, Date.now() - roundStartedAt),
            finish: calls.length > 0 ? "tool-calls" : answered ? "answer" : "other",
            toolCalls: calls.length,
            ...(payload.usage ? { usage: roundUsage(payload.usage) } : {}),
          };
        });
        if (payload.error) {
          return failure("DeepSeek returned a failed response.", "provider-error");
        }

        const choice = payload.choices?.[0];
        const message = choice?.message;
        if (!choice || !message) {
          return failure("DeepSeek returned no response choice.", "malformed-response");
        }
        if (choice.finish_reason === "length") {
          return failure("DeepSeek reached its output-token limit.", "output-limit");
        }
        if (choice.finish_reason === "content_filter") {
          return failure("DeepSeek filtered the response content.", "content-filter");
        }

        const calls = toolCalls(message);
        if (calls.length === 0) {
          if (typeof message.content !== "string" || !message.content) {
            return failure(
              finalNoToolsRound
                ? `DeepSeek exhausted the ${MAX_TOOL_ROUNDS}-round repository tool budget without a final answer.`
                : "DeepSeek completed without a final text response.",
              finalNoToolsRound ? "tool-budget-exhausted" : "no-final-answer",
            );
          }
          opts.onChunk?.(message.content);
          responseChars = message.content.length;
          return {
            stdout: message.content,
            stderr: "",
            code: 0,
            ...(hasMeasuredUsage ? { usage } : {}),
            invocation: invocation("completed"),
          };
        }
        if (!withTools) {
          return failure(
            "DeepSeek attempted a tool call in an invocation with no tools.",
            "policy-violation",
          );
        }
        if (finalNoToolsRound) {
          return failure(
            `DeepSeek exhausted the ${MAX_TOOL_ROUNDS}-round repository tool budget without a final answer.`,
            "tool-budget-exhausted",
          );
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
            return failure("DeepSeek returned a malformed function call.", "malformed-response");
          }
          const bucket = knownToolNames.has(call.function.name)
            ? call.function.name
            : "other";
          toolCallCounts[bucket] = (toolCallCounts[bucket] ?? 0) + 1;
          const toolStartedAt = Date.now();
          const name = call.function.name;
          const rawArguments = call.function.arguments;
          let content: string;
          try {
            // Non-null: `none` invocations returned above before any execution.
            content = await tools!.execute(name, rawArguments);
          } catch {
            emit(() => ({
              kind: "tool",
              round: roundNumber,
              tool: bucket,
              observation: { outcome: "error" },
              resultChars: 0,
              latencyMs: Math.max(0, Date.now() - toolStartedAt),
            }));
            return failure(
              "CodeWiki could not execute a DeepSeek repository tool.",
              "tool-error",
            );
          }
          toolResultChars += content.length;
          const result = content;
          emit(() => {
            let observation: AgentToolObservation;
            try {
              observation = toolset
                ? (toolset.observe?.(name, rawArguments, result) ?? observeToolResult(result))
                : observeRepositoryToolCall(name, result);
            } catch {
              observation = { outcome: "error" };
            }
            return {
              kind: "tool",
              round: roundNumber,
              tool: bucket,
              observation,
              resultChars: result.length,
              latencyMs: Math.max(0, Date.now() - toolStartedAt),
            };
          });
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }
      }

      // Unreachable: every round returns a result or a failure above. Kept as
      // the typed fallthrough for the loop.
      return failure(
        `DeepSeek exceeded the ${MAX_TOOL_ROUNDS}-round repository tool limit.`,
        "tool-budget-exhausted",
      );
    },
  };
}
