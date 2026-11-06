import { terminalReasonOfExit } from "@/lib/agents/cancellation";
import type { AgentStage } from "@/lib/agents/agent";
import type { AgentCall } from "@/lib/agents/metered";
import type { OutlinePhase } from "./outline-phase";
import type { RunAgentRef } from "./run-store";
import { estimateTokens, type TokenUsage } from "@/lib/agents/token-usage";

export type PlanningRunStatus = "running" | "completed" | "failed" | "cancelled";

/* ------------------------------------------------------------------------ */
/* Per-invocation cost attribution (COD-106)                                 */
/* ------------------------------------------------------------------------ */

/** Most records a run keeps. Overflow increments `droppedInvocations` —
 * a bounded history that says how much it dropped, never a silent cap. */
export const MAX_INVOCATION_RECORDS = 200;
/** Unit ids are bounded identifiers (slice ids); clamp defensively. */
const MAX_UNIT_CHARS = 120;
/** Tool histograms are bounded at the adapter (3 known names + "other");
 * clamp defensively in case a record arrives from elsewhere. */
const MAX_TOOL_NAMES = 8;

/** The Agent stages Planning cost is attributed to, in pipeline order. `other`
 * catches the rest (an Ask invocation, a label from an older record) — never
 * dropped, never invented. */
export const PLANNING_STAGES = [
  "survey",
  "outline",
  "scout",
  "merge",
  "frontier",
  "generation",
  "categorize",
  "other",
] as const satisfies readonly AgentStage[];
export type PlanningStage = (typeof PLANNING_STAGES)[number];

/**
 * Token counts with explicit provenance (COD-106 AC): `provider` = exact
 * counts the API reported; `estimated` = char-based approximation;
 * `unavailable` = no basis at all (nothing came back to estimate from).
 * Optional fields (cached/reasoning) are absent when the source cannot
 * observe them — absence means unavailable, never zero.
 */
export type PlanningTokenAttribution = {
  source: "provider" | "estimated" | "unavailable";
  promptTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
};

/**
 * One attributed unit of Planning cost: a real Agent invocation, or an
 * avoided one (cache hit). Counts, sizes, durations, and bounded identifiers
 * only — prompts, tool arguments/results, source content, and credentials
 * never enter this record.
 */
export type PlanningInvocationRecord = {
  queueMs?: number;
  executionMs?: number;
  stage: PlanningStage;
  /** Bounded unit id inside the stage (e.g. slice id "area:auth"). */
  unit?: string;
  agentId: string;
  model: string | null;
  /** Adapter transport; absent when the adapter reported nothing (fakes). */
  transport?: "api" | "cli";
  tokens: PlanningTokenAttribution;
  /** Provider request rounds; absent = unobservable (CLI). */
  apiRounds?: number;
  /** Repository tool calls by tool name; absent = unobservable (CLI). */
  toolCalls?: Record<string, number>;
  retries?: number;
  durationMs: number;
  /** Bounded reason vocabulary from the Agent port (AgentTerminalReason). */
  terminalReason: string;
  requestChars?: number;
  responseChars?: number;
  toolResultChars?: number;
  /** True when no Agent ran (scout-cache hit) — visible but never counted
   * as a real invocation. */
  avoided?: boolean;
  /** True for speculative scout-ahead work. */
  speculative?: boolean;
};

/** Aggregated cost for one stage — the drill-down row in the Plan summary. */
export type PlanningStageCost = {
  stage: PlanningStage;
  calls: number;
  avoidedCalls: number;
  speculativeCalls: number;
  /** How many of `calls` carried exact provider-reported tokens. */
  providerReportedCalls: number;
  promptTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  apiRounds: number;
  toolCalls: Record<string, number>;
  retries: number;
  durationMs: number;
  failures: number;
  terminalReasons: Record<string, number>;
};

export type PlanningThroughput = {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  status: PlanningRunStatus;
  currentPhase: OutlinePhase;
  phaseStartedAt: string;
  phaseDurationsMs: Partial<Record<OutlinePhase | "preparing" | "coverage", number>>;
  scoutCacheHits: number;
  scoutCacheMisses: number;
  validationRetries: number;
  approvedPages: number;
  groupedGenerationCalls: number;
  groupedPages: number;
  speculativeAgentCalls: number;
  speculativeCacheHits: number;
  speculativeDiscarded: number;
  hiddenPlanningMs: number;
  foregroundWaitSavedMs: number;
  /** Bounded per-invocation cost log (COD-106). */
  invocations: PlanningInvocationRecord[];
  /** Records dropped once the bounded log filled — visible, not silent. */
  droppedInvocations: number;
};

export type PlanningRunSummary = {
  runId: string;
  startedAt: string;
  finishedAt: string;
  status: Exclude<PlanningRunStatus, "running">;
  phaseDurationsMs: PlanningThroughput["phaseDurationsMs"];
  elapsedMs: number;
  planningCalls: number;
  generationCalls: number;
  estimatedPlanningTokens: number;
  estimatedGenerationTokens: number;
  scoutCacheHits: number;
  scoutCacheMisses: number;
  validationRetries: number;
  approvedPages: number;
  successfulPages: number;
  failedPages: number;
  pagesPerHour: number;
  groupedGenerationCalls: number;
  groupedPages: number;
  avoidedGenerationCalls: number;
  speculativeAgentCalls: number;
  speculativeCacheHits: number;
  speculativeDiscarded: number;
  hiddenPlanningMs: number;
  /**
   * The Agent + model that drove the run. Optional because summaries persisted
   * before the recent-runs list carry none, and because a run can reach a
   * terminal status before any CLI phase stamped one.
   */
  agent?: RunAgentRef;
  /* COD-106 attribution — optional so pre-COD-106 persisted summaries
   * (COD-95 history) remain valid values of this type when read back. */
  stageCosts?: PlanningStageCost[];
  /** Set when any invocation ended in `tool-budget-exhausted` — the stage
   * (and unit) responsible for a tool-round-budget failure. */
  budgetExhausted?: { stage: PlanningStage; unit?: string };
  invocations?: PlanningInvocationRecord[];
  droppedInvocations?: number;
};

function elapsedMs(from: string, to: string): number {
  return Math.max(0, Date.parse(to) - Date.parse(from));
}

function addDuration(
  target: PlanningThroughput["phaseDurationsMs"],
  phase: keyof PlanningThroughput["phaseDurationsMs"],
  durationMs: number,
): void {
  target[phase] = (target[phase] ?? 0) + Math.max(0, durationMs);
}

export function emptyPlanningThroughput(now = new Date().toISOString()): PlanningThroughput {
  return {
    runId: `plan-${Date.parse(now)}-${Math.random().toString(36).slice(2, 8)}`,
    startedAt: now,
    status: "running",
    currentPhase: "idle",
    phaseStartedAt: now,
    phaseDurationsMs: {},
    scoutCacheHits: 0,
    scoutCacheMisses: 0,
    validationRetries: 0,
    approvedPages: 0,
    groupedGenerationCalls: 0,
    groupedPages: 0,
    speculativeAgentCalls: 0,
    speculativeCacheHits: 0,
    speculativeDiscarded: 0,
    hiddenPlanningMs: 0,
    foregroundWaitSavedMs: 0,
    invocations: [],
    droppedInvocations: 0,
  };
}

/**
 * Append one attributed invocation to the run's bounded log. Identifiers are
 * clamped here — the single chokepoint — so no unbounded string reaches the
 * live snapshot or the persisted history.
 */
export function recordInvocation(
  throughput: PlanningThroughput,
  record: PlanningInvocationRecord,
): void {
  if (throughput.invocations.length >= MAX_INVOCATION_RECORDS) {
    throughput.droppedInvocations += 1;
    return;
  }
  const toolCalls = record.toolCalls
    ? Object.fromEntries(Object.entries(record.toolCalls).slice(0, MAX_TOOL_NAMES))
    : undefined;
  throughput.invocations.push({
    ...record,
    ...(record.unit !== undefined ? { unit: record.unit.slice(0, MAX_UNIT_CHARS) } : {}),
    ...(toolCalls ? { toolCalls } : {}),
  });
}

/**
 * Build the attribution record for one observed Agent call (the metering
 * sink's job, COD-106). Token provenance: exact `usage` → `provider`;
 * otherwise a char-based estimate → `estimated`; a failed/cancelled call
 * with no output and no usage → `unavailable` (we refuse to guess what a
 * request that may never have reached the provider consumed).
 *
 * Only sizes and bounded labels leave the call — never `call.prompt` or
 * `call.output` themselves.
 */
export function invocationRecordFromCall(input: {
  call: AgentCall;
  agent: { id: string; model: string | null };
  /** Stage when the call carries no attribution (e.g. per-page generation
   * invokes that don't label themselves). */
  fallbackStage?: PlanningStage;
  speculative?: boolean;
}): PlanningInvocationRecord {
  const { call } = input;
  const attributedStage = call.attribution?.stage ?? input.fallbackStage;
  const stage: PlanningStage =
    attributedStage && (PLANNING_STAGES as readonly string[]).includes(attributedStage)
      ? (attributedStage as PlanningStage)
      : "other";
  const tokens: PlanningTokenAttribution = call.usage
    ? {
        source: "provider",
        promptTokens: call.usage.inputTokens,
        outputTokens: call.usage.outputTokens,
        ...(call.usage.cachedInputTokens !== undefined
          ? { cachedInputTokens: call.usage.cachedInputTokens }
          : {}),
        ...(call.usage.reasoningTokens !== undefined
          ? { reasoningTokens: call.usage.reasoningTokens }
          : {}),
      }
    : call.code === 0 || call.output.length > 0
      ? {
          source: "estimated",
          promptTokens: estimateTokens(call.prompt),
          outputTokens: estimateTokens(call.output),
        }
      : { source: "unavailable", promptTokens: 0, outputTokens: 0 };
  const invocation = call.invocation;
  return {
    ...(invocation?.queueMs !== undefined ? { queueMs: invocation.queueMs } : {}),
    ...(invocation?.executionMs !== undefined ? { executionMs: invocation.executionMs } : {}),
    stage,
    ...(call.attribution?.unit !== undefined ? { unit: call.attribution.unit } : {}),
    agentId: input.agent.id,
    model: input.agent.model,
    ...(invocation ? { transport: invocation.transport } : {}),
    tokens,
    ...(invocation?.apiRounds !== undefined ? { apiRounds: invocation.apiRounds } : {}),
    ...(invocation?.toolCalls ? { toolCalls: invocation.toolCalls } : {}),
    ...(invocation?.retries !== undefined ? { retries: invocation.retries } : {}),
    durationMs: call.durationMs,
    terminalReason: invocation?.terminalReason ?? terminalReasonOfExit(call.code),
    ...(invocation?.requestChars !== undefined
      ? { requestChars: invocation.requestChars }
      : {}),
    ...(invocation?.responseChars !== undefined
      ? { responseChars: invocation.responseChars }
      : {}),
    ...(invocation?.toolResultChars !== undefined
      ? { toolResultChars: invocation.toolResultChars }
      : {}),
    ...(input.speculative ? { speculative: true } : {}),
  };
}

/** The avoided-invocation record for a scout-cache hit: visible in the cost
 * log, excluded from every call count (COD-106 AC). */
export function avoidedInvocationRecord(input: {
  stage: PlanningStage;
  unit?: string;
  agent: { id: string; model: string | null };
  speculative?: boolean;
}): PlanningInvocationRecord {
  return {
    stage: input.stage,
    ...(input.unit !== undefined ? { unit: input.unit } : {}),
    agentId: input.agent.id,
    model: input.agent.model,
    tokens: { source: "unavailable", promptTokens: 0, outputTokens: 0 },
    durationMs: 0,
    terminalReason: "cache-hit",
    avoided: true,
    ...(input.speculative ? { speculative: true } : {}),
  };
}

/** Group the invocation log into per-stage totals, in pipeline order. */
export function aggregateStageCosts(
  invocations: readonly PlanningInvocationRecord[],
): PlanningStageCost[] {
  const byStage = new Map<PlanningStage, PlanningStageCost>();
  for (const record of invocations) {
    const stage = PLANNING_STAGES.includes(record.stage) ? record.stage : "other";
    let cost = byStage.get(stage);
    if (!cost) {
      cost = {
        stage,
        calls: 0,
        avoidedCalls: 0,
        speculativeCalls: 0,
        providerReportedCalls: 0,
        promptTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        apiRounds: 0,
        toolCalls: {},
        retries: 0,
        durationMs: 0,
        failures: 0,
        terminalReasons: {},
      };
      byStage.set(stage, cost);
    }
    if (record.avoided) {
      cost.avoidedCalls += 1;
      continue; // never counted as a real invocation (COD-106 AC)
    }
    cost.calls += 1;
    if (record.speculative) cost.speculativeCalls += 1;
    if (record.tokens.source === "provider") cost.providerReportedCalls += 1;
    cost.promptTokens += record.tokens.promptTokens;
    cost.outputTokens += record.tokens.outputTokens;
    cost.cachedInputTokens += record.tokens.cachedInputTokens ?? 0;
    cost.reasoningTokens += record.tokens.reasoningTokens ?? 0;
    cost.apiRounds += record.apiRounds ?? 0;
    for (const [name, count] of Object.entries(record.toolCalls ?? {})) {
      cost.toolCalls[name] = (cost.toolCalls[name] ?? 0) + count;
    }
    cost.retries += record.retries ?? 0;
    cost.durationMs += record.durationMs;
    if (record.terminalReason !== "completed") cost.failures += 1;
    cost.terminalReasons[record.terminalReason] =
      (cost.terminalReasons[record.terminalReason] ?? 0) + 1;
  }
  return PLANNING_STAGES.filter((stage) => byStage.has(stage)).map(
    (stage) => byStage.get(stage)!,
  );
}

export function transitionPlanningThroughput(
  throughput: PlanningThroughput,
  phase: OutlinePhase,
  now = new Date().toISOString(),
): void {
  if (throughput.status !== "running") return;
  addDuration(
    throughput.phaseDurationsMs,
    throughput.currentPhase,
    elapsedMs(throughput.phaseStartedAt, now),
  );
  throughput.currentPhase = phase;
  throughput.phaseStartedAt = now;
}

export function resumePlanningThroughput(
  throughput: PlanningThroughput,
  phase: OutlinePhase,
  now = new Date().toISOString(),
): void {
  throughput.status = "running";
  delete throughput.finishedAt;
  throughput.currentPhase = phase;
  throughput.phaseStartedAt = now;
}

export function recordPreparation(
  throughput: PlanningThroughput,
  durationMs: number,
): void {
  addDuration(throughput.phaseDurationsMs, "preparing", durationMs);
  const adjustedStart = new Date(Date.parse(throughput.startedAt) - Math.max(0, durationMs));
  throughput.startedAt = adjustedStart.toISOString();
}

export function recordCoverageRecompute(
  throughput: PlanningThroughput,
  durationMs: number,
): void {
  addDuration(throughput.phaseDurationsMs, "coverage", durationMs);
}

export function recordScoutCacheResult(
  throughput: PlanningThroughput,
  result: "hit" | "miss",
): void {
  if (result === "hit") throughput.scoutCacheHits += 1;
  else throughput.scoutCacheMisses += 1;
}

export function recordValidationRetry(throughput: PlanningThroughput): void {
  throughput.validationRetries += 1;
}

export function recordApprovedPages(
  throughput: PlanningThroughput,
  count: number,
): void {
  throughput.approvedPages = Math.max(0, count);
}

export function recordGroupedGeneration(
  throughput: PlanningThroughput,
  pages: number,
): void {
  throughput.groupedGenerationCalls += 1;
  throughput.groupedPages += Math.max(0, pages);
}

export function recordSpeculativePlanning(
  throughput: PlanningThroughput,
  input: {
    agentCalls?: number;
    cacheHits?: number;
    discarded?: number;
    hiddenMs?: number;
    foregroundWaitSavedMs?: number;
  },
): void {
  throughput.speculativeAgentCalls += Math.max(0, input.agentCalls ?? 0);
  throughput.speculativeCacheHits += Math.max(0, input.cacheHits ?? 0);
  throughput.speculativeDiscarded += Math.max(0, input.discarded ?? 0);
  throughput.hiddenPlanningMs += Math.max(0, input.hiddenMs ?? 0);
  throughput.foregroundWaitSavedMs += Math.max(0, input.foregroundWaitSavedMs ?? 0);
}

export function summarizePlanningThroughput(input: {
  throughput: PlanningThroughput;
  tokenUsage: TokenUsage;
  pages: readonly { status: "queued" | "running" | "done" | "failed" }[];
  status: Exclude<PlanningRunStatus, "running">;
  /** The run's frozen Agent identity, carried into the durable history. */
  agent?: RunAgentRef;
  now?: string;
}): PlanningRunSummary {
  const now = input.now ?? new Date().toISOString();
  const phaseDurationsMs = { ...input.throughput.phaseDurationsMs };
  if (input.throughput.status === "running") {
    addDuration(
      phaseDurationsMs,
      input.throughput.currentPhase,
      elapsedMs(input.throughput.phaseStartedAt, now),
    );
  }
  const successfulPages = input.pages.filter((page) => page.status === "done").length;
  const failedPages = input.pages.filter((page) => page.status === "failed").length;
  const generationMs = phaseDurationsMs.batching ?? 0;
  const invocations = input.throughput.invocations;
  const exhausted = invocations.find(
    (record) => record.terminalReason === "tool-budget-exhausted",
  );
  return {
    runId: input.throughput.runId,
    startedAt: input.throughput.startedAt,
    finishedAt: now,
    status: input.status,
    phaseDurationsMs,
    elapsedMs: elapsedMs(input.throughput.startedAt, now),
    planningCalls: input.tokenUsage.planning.calls,
    generationCalls: input.tokenUsage.generation.calls,
    estimatedPlanningTokens:
      input.tokenUsage.planning.promptTokens + input.tokenUsage.planning.outputTokens,
    estimatedGenerationTokens:
      input.tokenUsage.generation.promptTokens + input.tokenUsage.generation.outputTokens,
    scoutCacheHits: input.throughput.scoutCacheHits,
    scoutCacheMisses: input.throughput.scoutCacheMisses,
    validationRetries: input.throughput.validationRetries,
    approvedPages: input.throughput.approvedPages,
    successfulPages,
    failedPages,
    pagesPerHour:
      successfulPages > 0 && generationMs > 0
        ? successfulPages / (generationMs / 3_600_000)
        : 0,
    groupedGenerationCalls: input.throughput.groupedGenerationCalls,
    groupedPages: input.throughput.groupedPages,
    avoidedGenerationCalls: Math.max(
      0,
      input.throughput.groupedPages - input.throughput.groupedGenerationCalls,
    ),
    speculativeAgentCalls: input.throughput.speculativeAgentCalls,
    speculativeCacheHits: input.throughput.speculativeCacheHits,
    speculativeDiscarded: input.throughput.speculativeDiscarded,
    hiddenPlanningMs: input.throughput.hiddenPlanningMs,
    ...(input.agent ? { agent: { ...input.agent } } : {}),
    stageCosts: aggregateStageCosts(invocations),
    ...(exhausted
      ? {
          budgetExhausted: {
            stage: exhausted.stage,
            ...(exhausted.unit !== undefined ? { unit: exhausted.unit } : {}),
          },
        }
      : {}),
    invocations: [...invocations],
    droppedInvocations: input.throughput.droppedInvocations,
  };
}

export function finishPlanningThroughput(
  throughput: PlanningThroughput,
  summary: PlanningRunSummary,
): void {
  throughput.status = summary.status;
  throughput.finishedAt = summary.finishedAt;
  throughput.phaseDurationsMs = { ...summary.phaseDurationsMs };
}
