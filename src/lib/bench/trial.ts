/**
 * Assembling one trial record from what a run actually produced (COD-205).
 *
 * Pure. The runner performs the workflow and hands over the Agent calls it
 * metered plus the scorer's verdict; everything here is folding.
 *
 * One workflow run is not one Agent call. A generation that used its single
 * validation retry made two; a refresh across Pages made many. So a trial's
 * telemetry is an aggregate, and the aggregation rule is the same one the
 * distributions use: **a metric is unavailable unless every call reported it.**
 * Summing the observable subset would present a partial count as a total, which
 * is the fabricated parity `agent.ts:310` refuses.
 */

import type { AgentTerminalReason } from "@/lib/agents/agent";
import type { AgentCall } from "@/lib/agents/metered";
import { estimateTokens } from "@/lib/wiki/runtime/token-usage";

import type {
  BenchFailureCategory,
  BenchTrial,
  BenchWorkflow,
  Observed,
  ScorerVerdict,
  ToolRetrieval,
} from "./types";

/** The observed half of a trial: what the transport was able to report. */
export type TrialObservation = Pick<BenchTrial, "usage" | "telemetry">;

/**
 * A call's terminal reason, falling back to its exit code.
 *
 * `invocation` is absent on legacy and fake results; the code is the only other
 * evidence, and 143 is the shared cancellation code both transports converge on
 * (`runtime/native-agent.ts`, `collect.ts:57`).
 */
export function terminalReasonOf(
  call: Pick<AgentCall, "code" | "invocation">,
): AgentTerminalReason {
  if (call.invocation) return call.invocation.terminalReason;
  if (call.code === 0) return "completed";
  return call.code === 143 ? "cancelled" : "error";
}

/**
 * Sum a per-call metric, or report it unavailable.
 *
 * `read` returns undefined for a call that could not observe the metric — a CLI
 * adapter cannot see its agent's internal rounds — and one such call makes the
 * whole trial's figure unavailable rather than an undercount.
 */
function summed(
  calls: readonly AgentCall[],
  read: (call: AgentCall) => number | undefined,
): Observed<number> {
  let total = 0;
  for (const call of calls) {
    const value = read(call);
    if (value === undefined) return { source: "unavailable" };
    total += value;
  }
  return { source: "provider", value: total };
}

/** Merge per-call tool histograms, or report them unavailable. */
function mergedToolCalls(
  calls: readonly AgentCall[],
): Observed<Record<string, number>> {
  const merged: Record<string, number> = {};
  for (const call of calls) {
    const counts = call.invocation?.toolCalls;
    if (!counts) return { source: "unavailable" };
    for (const [tool, n] of Object.entries(counts)) {
      merged[tool] = (merged[tool] ?? 0) + n;
    }
  }
  return { source: "provider", value: merged };
}

/**
 * Fold every Agent call a trial made into one observation.
 *
 * Token usage is the one metric that never degrades to unavailable: a CLI
 * adapter reports no counts, but the prompt and output are right there, so it
 * falls back to the same `chars / 4` approximation the rest of CodeWiki uses
 * (`token-usage.ts:16`) and marks the result `estimated`. That keeps
 * cross-transport cost comparable while never letting an estimate be read as a
 * measurement — the provenance model `PlanningTokenAttribution` established.
 */
export function observeCalls(calls: readonly AgentCall[]): TrialObservation {
  if (calls.length === 0) {
    return {
      usage: { source: "unavailable" },
      telemetry: {
        terminalReason: "error",
        apiRounds: { source: "unavailable" },
        toolCalls: { source: "unavailable" },
        retries: { source: "unavailable" },
      },
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let sawCached = false;
  let sawReasoning = false;
  let estimated = false;

  for (const call of calls) {
    if (call.usage) {
      inputTokens += call.usage.inputTokens;
      outputTokens += call.usage.outputTokens;
      if (call.usage.cachedInputTokens !== undefined) {
        cachedInputTokens += call.usage.cachedInputTokens;
        sawCached = true;
      }
      if (call.usage.reasoningTokens !== undefined) {
        reasoningTokens += call.usage.reasoningTokens;
        sawReasoning = true;
      }
    } else {
      inputTokens += estimateTokens(call.prompt);
      outputTokens += estimateTokens(call.output);
      estimated = true;
    }
  }

  return {
    usage: {
      source: estimated ? "estimated" : "provider",
      value: {
        inputTokens,
        outputTokens,
        // Absent, not zero, when no call could observe them.
        ...(sawCached ? { cachedInputTokens } : {}),
        ...(sawReasoning ? { reasoningTokens } : {}),
      },
    },
    telemetry: {
      // The reason the trial ended is the reason its last call ended.
      terminalReason: terminalReasonOf(calls[calls.length - 1]),
      apiRounds: summed(calls, (c) => c.invocation?.apiRounds),
      toolCalls: mergedToolCalls(calls),
      retries: summed(calls, (c) => c.invocation?.retries),
    },
  };
}

/**
 * Why a trial produced no usable result — null when it produced one.
 *
 * A trial that ran cleanly and scored badly is **not** a failure: it is the
 * measurement. `failure` answers "why is there nothing to score", so an Agent
 * that answered fully and missed half the gold has `failure: null` and
 * `success: false`, and only the scores carry that story.
 */
export function classifyFailure(input: {
  terminalReason: AgentTerminalReason;
  thrown: boolean;
  hasOutput: boolean;
  /** A workflow-level refusal the Agent itself reported no error for — most
   * often a Page that never passed validation. */
  workflowFailure?: BenchFailureCategory | null;
}): BenchFailureCategory | null {
  // The Agent's own reason is the most specific evidence available.
  if (input.terminalReason !== "completed") return input.terminalReason;
  if (input.thrown) return "error";
  if (input.workflowFailure) return input.workflowFailure;
  if (!input.hasOutput) return "output-unparseable";
  return null;
}

export type BuildTrialInput = {
  runId: string;
  caseId: string;
  workflow: BenchWorkflow;
  trialIndex: number;
  /** Trial wall clock, which includes the non-Agent work around the calls. */
  durationMs: number;
  calls: readonly AgentCall[];
  /** Null when the workflow produced nothing a scorer could read. */
  verdict: ScorerVerdict | null;
  thrown: boolean;
  /** Set when the workflow refused its own result — a Page that never
   * validated is a failed trial, not a trial that merely scored zero. */
  workflowFailure?: BenchFailureCategory | null;
  /** How early the read path reached gold, from the trial's trace (COD-209).
   * Omitted means nothing observed it. */
  toolRetrieval?: Observed<ToolRetrieval>;
};

/**
 * A workflow that finished and was scored without calling the Agent: a diff
 * whose drift check found nothing stale (COD-212). Zero is then a measurement,
 * not a gap, so every count is a provided zero. A trial with no calls that
 * threw, or produced nothing to score, still goes through `observeCalls`,
 * which reports it unavailable and ended in error.
 */
const NO_AGENT_NEEDED: TrialObservation = {
  usage: { source: "provider", value: { inputTokens: 0, outputTokens: 0 } },
  telemetry: {
    terminalReason: "completed",
    apiRounds: { source: "provider", value: 0 },
    toolCalls: { source: "provider", value: {} },
    retries: { source: "provider", value: 0 },
  },
};

/**
 * Build the record one trial contributes to the run.
 *
 * `toolRetrieval` comes from the trial's trace, which alone records which
 * files the Agent read (`trace.ts`). Without one it is unavailable, never
 * zero: a CLI transport's reads happen where no tool event can see them.
 *
 * An Agent-level failure discards the scores even when a scorer produced them.
 * The two failure kinds are not alike: a Page that failed validation *is* a
 * measured zero — the Agent wrote something and it was not usable — but a
 * truncated provider response means nothing was written at all, and recording
 * that as `recall: 0` drags the distribution down with a number no run earned.
 * The first blessed baseline lost two flow trials to `malformed-response` and
 * reported mean recall 0.60 where the three scoreable trials all scored 1.00.
 */
export function buildTrial(input: BuildTrialInput): BenchTrial {
  const observation =
    input.calls.length === 0 && !input.thrown && input.verdict !== null
      ? NO_AGENT_NEEDED
      : observeCalls(input.calls);
  const agentFailed = observation.telemetry.terminalReason !== "completed";
  const scores = agentFailed ? null : (input.verdict?.scores ?? null);

  return {
    runId: input.runId,
    caseId: input.caseId,
    workflow: input.workflow,
    trialIndex: input.trialIndex,
    durationMs: input.durationMs,
    success: input.verdict?.success ?? false,
    scores,
    toolRetrieval: input.toolRetrieval ?? { source: "unavailable" },
    usage: observation.usage,
    telemetry: observation.telemetry,
    failure: classifyFailure({
      terminalReason: observation.telemetry.terminalReason,
      thrown: input.thrown,
      hasOutput: input.verdict !== null,
      workflowFailure: input.workflowFailure,
    }),
    notes: input.verdict?.notes ?? {},
  };
}
