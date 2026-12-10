/**
 * CodeWiki's native Agent runtime (COD-206): a bounded, read-only tool loop
 * that drives any {@link ModelAdapter} behind the ordinary Agent port.
 *
 * Every behavior the frozen COD-205 baseline measured lives here, with the
 * limits it used read from a {@link NativeRuntimePolicy}:
 * the tool-round budget and its final no-tools round, the transient retries of
 * one round, the repository-access policy and toolset injection,
 * cancellation, the trace (COD-209), and the bounded terminal reasons.
 */

import type {
  Agent,
  AgentInvocationTelemetry,
  AgentInvokeOptions,
  AgentResult,
  AgentTerminalReason,
  AgentToolDefinition,
  AgentToolObservation,
  AgentTraceEvent,
  AgentTransientCause,
  AgentUsage,
} from "../agent";
import { CANCELLED_EXIT_CODE } from "../cancellation";
import { sleepUnlessAborted } from "../failure";
import { observeToolResult } from "../repository-tools";
import type {
  ModelAdapter,
  ModelTurnOutcome,
  ModelTurnRequest,
  RuntimeMessage,
  RuntimeToolExecutor,
} from "./contract";
import { backoffFor, resolveRuntimePolicy, type NativeRuntimePolicy } from "./policy";
import { RequestBudgetError, type RequestBudgetStop } from "./request-budget";

export type NativeAgentSpec = {
  /** Catalog id the Agent reports, such as `deepseek`. */
  id: string;
  adapter: ModelAdapter;
  effort?: string | null;
  policy?: Partial<NativeRuntimePolicy>;
  /**
   * The repository tools this Agent declares when no toolset is injected, as
   * one value (repository-tools.ts `repositoryToolSet`): their definitions, an
   * executor for exactly those under a `scoped` allowlist when given, and how
   * a result reads in the trace.
   */
  repositoryTools: {
    definitions: readonly AgentToolDefinition[];
    createExecutor: (cwd: string, scope?: readonly string[]) => RuntimeToolExecutor;
    observe: (name: string, content: string) => AgentToolObservation;
  };
  sleep?: (milliseconds: number) => Promise<void>;
};

/** An Agent driven by the native runtime, which also states the policy it runs under. */
export type NativeAgent = Agent & { readonly runtimePolicy: Readonly<NativeRuntimePolicy> };

const TOOLSET_INSTRUCTION =
  "You are CodeWiki's Agent. Use only the provided tools. Return only the output requested by the user prompt.";
const REPOSITORY_INSTRUCTION =
  "You are CodeWiki's repository-reading Agent. Use the provided read-only repository tools to verify every code claim and citation. Never invent a path or symbol. Return only the output requested by the user prompt.";
const SELF_CONTAINED_INSTRUCTION =
  "You are CodeWiki's Agent. The user prompt is self-contained; work only from its content. Return only the output requested by the user prompt.";
const BUDGET_EXHAUSTED_NOTICE =
  "The repository tool budget is exhausted. Provide your final answer now, using only the evidence already collected.";
const BUDGETED_RESPONSE_BYTES = 256 * 1024;

/** Where a transient cause that outlasted its retries ends, as a terminal reason. */
const EXHAUSTED_REASON: Record<AgentTransientCause, AgentTerminalReason> = {
  "rate-limit": "provider-error",
  unavailable: "provider-error",
  network: "network-error",
  capacity: "provider-capacity",
  "malformed-body": "malformed-response",
};

function addUsage(total: AgentUsage, usage: AgentUsage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.cachedInputTokens = (total.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
}

export function createNativeAgent(spec: NativeAgentSpec): NativeAgent {
  const policy = resolveRuntimePolicy(spec.policy);
  const { adapter } = spec;
  const label = adapter.label;
  const sleep =
    spec.sleep ??
    ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const repositoryTools = spec.repositoryTools;
  const knownRepositoryTools = new Set(
    repositoryTools.definitions.map((tool) => tool.function.name),
  );
  const observeRepository = repositoryTools.observe;

  return {
    id: spec.id,
    version: null,
    model: adapter.model,
    effort: spec.effort ?? null,
    toolChannel: "api",
    runtimePolicy: policy,
    async invoke(prompt, opts: AgentInvokeOptions): Promise<AgentResult> {
      // Counts and sizes only — never content (COD-106).
      let apiRounds = 0;
      let retries = 0;
      let responseChars = 0;
      let toolResultChars = 0;
      let budgetStop: RequestBudgetStop | undefined;
      const toolCallCounts: Record<string, number> = {};
      const invocation = (
        terminalReason: AgentTerminalReason,
        transientCause?: AgentTransientCause,
      ): AgentInvocationTelemetry => ({
        transport: "api",
        terminalReason,
        ...(budgetStop && { budgetStop }),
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
        return { stdout: "", stderr: "", code: CANCELLED_EXIT_CODE, invocation: invocation("cancelled") };
      }
      const cwd = opts.cwd;
      const access = opts.repositoryAccess ?? { mode: "full" as const };
      // An injected toolset replaces the repository tools wholesale: its
      // definitions are declared instead of the repository set, its executor runs the calls, and `repositoryAccess` is not
      // consulted — the toolset is the access decision.
      const toolset = opts.toolset ?? null;
      const withRepository = !toolset && access.mode !== "none";
      const withTools = Boolean(toolset) || withRepository;
      const definitions = toolset ? toolset.definitions : repositoryTools.definitions;
      const knownToolNames = toolset
        ? new Set(toolset.definitions.map((tool) => tool.function.name))
        : knownRepositoryTools;
      // Under `none` the executor is never constructed — a policy violation
      // would have nothing to execute against even if a tool call slipped in.
      const tools: RuntimeToolExecutor | null = toolset
        ? toolset
        : withRepository
          ? repositoryTools.createExecutor(cwd, access.mode === "scoped" ? access.paths : undefined)
          : null;
      const messages: RuntimeMessage[] = [
        {
          role: "system",
          content: toolset
            ? (toolset.systemInstruction ?? TOOLSET_INSTRUCTION)
            : withRepository
              ? REPOSITORY_INSTRUCTION
              : SELF_CONTAINED_INSTRUCTION,
        },
        { role: "user", content: prompt },
      ];
      const usage: AgentUsage = { inputTokens: 0, outputTokens: 0 };
      let hasMeasuredUsage = false;
      const count = (measured: AgentUsage | undefined): void => {
        if (!measured) return;
        addUsage(usage, measured);
        hasMeasuredUsage = true;
      };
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
      const budgetExhausted = (): AgentResult =>
        failure(
          `${label} exhausted the ${policy.maxToolRounds}-round repository tool budget without a final answer.`,
          "tool-budget-exhausted",
        );
      const stopRequests = (error: RequestBudgetError): AgentResult => {
        budgetStop = error.limit;
        return failure(error.message, "request-budget-exhausted");
      };
      const cancelled = () => failure("", "cancelled", CANCELLED_EXIT_CODE);
      const ledger = opts.requestLedger;

      // After `maxToolRounds` tool rounds, one final round runs with tool
      // choice `none` (tools stay declared — the transcript references them)
      // so the budget ends in a real answer or an explicit failure, never
      // another repository call. Under `none` there is exactly one round and
      // no tools at all.
      const lastRound = withTools ? policy.maxToolRounds : 0;
      for (let round = 0; round <= lastRound; round++) {
        const finalNoToolsRound = withTools && round === policy.maxToolRounds;
        if (finalNoToolsRound) messages.push({ role: "user", content: BUDGET_EXHAUSTED_NOTICE });

        const roundNumber = apiRounds + 1;
        const roundStartedAt = Date.now();

        // One round, retried in place on any AgentTransientCause (COD-213).
        // A retry repeats the identical request: nothing about it was wrong.
        let outcome: ModelTurnOutcome | null = null;
        let declaresTools = false;
        for (let attempt = 0; attempt < policy.roundAttempts; attempt++) {
          if (ledger && opts.signal?.aborted) return cancelled();
          declaresTools = withTools && (ledger === undefined || ledger.remaining > 1);
          const request: ModelTurnRequest = {
            messages,
            tools: declaresTools ? definitions : null,
            toolChoice: finalNoToolsRound ? "none" : "auto",
            maxOutputTokens: ledger ? Math.min(ledger.maxOutputTokens, policy.maxOutputTokens) : policy.maxOutputTokens,
            ...(ledger && { maxResponseBytes: BUDGETED_RESPONSE_BYTES }),
            signal: opts.signal,
          };
          let serializedRequest: string | undefined;
          if (ledger) {
            try {
              serializedRequest = adapter.serializeRequest?.(request) ?? JSON.stringify(request);
              ledger.charge(serializedRequest);
            } catch (error) {
              if (error instanceof RequestBudgetError) return stopRequests(error);
              throw error;
            }
          }
          if (attempt === 0) apiRounds += 1;
          outcome = serializedRequest === undefined
            ? await adapter.turn(request)
            : await adapter.turn(request, serializedRequest);
          // A response the provider reported usage for is one it billed,
          // whether or not the round keeps it.
          if (outcome.kind !== "cancelled") count(outcome.usage);
          if (outcome.kind !== "transient" || attempt === policy.roundAttempts - 1) break;
          if (ledger?.remaining === 0) return stopRequests(new RequestBudgetError("request-limit"));
          const cause = outcome.cause;
          emit(() => ({ kind: "retry", round: roundNumber, attempt: attempt + 1, cause }));
          retries += 1;
          const delay = backoffFor(policy, attempt);
          if (ledger && !spec.sleep) await sleepUnlessAborted(delay, opts.signal);
          else await sleep(delay);
        }

        if (ledger && opts.signal?.aborted) return cancelled();
        if (!outcome || outcome.kind === "cancelled") return failure("", "cancelled", CANCELLED_EXIT_CODE);
        if (outcome.kind === "transient") {
          if (ledger?.remaining === 0) return stopRequests(new RequestBudgetError("request-limit"));
          // Retries ran out. `transientCause` is what tells the pipeline that
          // one more attempt, later, is worth making.
          return failure(outcome.message, EXHAUSTED_REASON[outcome.cause], 1, outcome.cause);
        }
        if (outcome.kind === "failure") {
          const failed = outcome;
          if (failed.responded) {
            emit(() => ({
              kind: "round",
              round: roundNumber,
              latencyMs: Math.max(0, Date.now() - roundStartedAt),
              finish: "other",
              toolCalls: 0,
              ...(failed.usage ? { usage: failed.usage } : {}),
            }));
          }
          return failure(failed.message, failed.reason);
        }

        const response = outcome;
        const calls = response.toolCalls;
        emit(() => {
          const answered =
            calls.length === 0 &&
            response.finish !== "length" &&
            response.finish !== "content-filter" &&
            typeof response.content === "string" &&
            response.content !== "";
          return {
            kind: "round",
            round: roundNumber,
            latencyMs: Math.max(0, Date.now() - roundStartedAt),
            finish: calls.length > 0 ? "tool-calls" : answered ? "answer" : "other",
            toolCalls: calls.length,
            ...(response.usage ? { usage: response.usage } : {}),
          };
        });

        if (response.finish === "length") {
          return failure(`${label} reached its output-token limit.`, "output-limit");
        }
        if (response.finish === "content-filter") {
          return failure(`${label} filtered the response content.`, "content-filter");
        }

        if (calls.length === 0) {
          if (typeof response.content !== "string" || !response.content) {
            return finalNoToolsRound
              ? budgetExhausted()
              : failure(`${label} completed without a final text response.`, "no-final-answer");
          }
          opts.onChunk?.(response.content);
          responseChars = response.content.length;
          return {
            stdout: response.content,
            stderr: "",
            code: 0,
            ...(hasMeasuredUsage ? { usage } : {}),
            invocation: invocation("completed"),
          };
        }
        if (!declaresTools) {
          if (ledger && withTools && ledger.remaining === 0) {
            return stopRequests(new RequestBudgetError("request-limit"));
          }
          return failure(
            `${label} attempted a tool call in an invocation with no tools.`,
            "policy-violation",
          );
        }
        if (finalNoToolsRound) return budgetExhausted();
        try {
          toolset?.reserveCalls?.(calls.length);
        } catch (error) {
          if (error instanceof RequestBudgetError) return stopRequests(error);
          throw error;
        }

        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: calls.filter((call) => call !== null),
          ...(response.providerState === undefined ? {} : { providerState: response.providerState }),
        });
        for (const call of calls) {
          if (ledger && opts.signal?.aborted) return cancelled();
          if (call === null) {
            return failure(`${label} returned a malformed function call.`, "malformed-response");
          }
          const bucket = knownToolNames.has(call.name) ? call.name : "other";
          toolCallCounts[bucket] = (toolCallCounts[bucket] ?? 0) + 1;
          const toolStartedAt = Date.now();
          let content: string;
          try {
            // Non-null: `none` invocations returned above before any execution.
            content = await tools!.execute(call.name, call.arguments);
          } catch (error) {
            if (ledger && opts.signal?.aborted) return cancelled();
            if (error instanceof RequestBudgetError) return stopRequests(error);
            emit(() => ({
              kind: "tool",
              round: roundNumber,
              tool: bucket,
              observation: { outcome: "error" },
              resultChars: 0,
              latencyMs: Math.max(0, Date.now() - toolStartedAt),
            }));
            return failure(`CodeWiki could not execute a ${label} repository tool.`, "tool-error");
          }
          if (ledger && opts.signal?.aborted) return cancelled();
          toolResultChars += content.length;
          const result = content;
          emit(() => {
            let observation: AgentToolObservation;
            try {
              observation = toolset
                ? (toolset.observe?.(call.name, call.arguments, result) ?? observeToolResult(result))
                : observeRepository(call.name, result);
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
          messages.push({ role: "tool", callId: call.id, content });
        }
      }

      // Unreachable: every round returns a result or a failure above. Kept as
      // the typed fallthrough for the loop.
      return failure(
        `${label} exceeded the ${policy.maxToolRounds}-round repository tool limit.`,
        "tool-budget-exhausted",
      );
    },
  };
}
