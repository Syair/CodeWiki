import type { OutlinePhase } from "./outline-phase";
import type { TokenUsage } from "./token-usage";

export type PlanningRunStatus = "running" | "completed" | "failed" | "cancelled";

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
  foregroundWaitSavedMs: number;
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
  };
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
    foregroundWaitSavedMs: input.throughput.foregroundWaitSavedMs,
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
