"use client";

import { Activity } from "lucide-react";
import type { PlanningRunSummary } from "@/lib/wiki/planning-throughput";

function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function phaseDuration(summary: PlanningRunSummary, phases: Array<keyof PlanningRunSummary["phaseDurationsMs"]>): number {
  return phases.reduce((total, phase) => total + (summary.phaseDurationsMs[phase] ?? 0), 0);
}

export function ThroughputSummary({
  summary,
}: {
  summary: PlanningRunSummary | undefined;
}) {
  if (!summary) return null;
  const calls = summary.planningCalls + summary.generationCalls;
  const tokens = summary.estimatedPlanningTokens + summary.estimatedGenerationTokens;
  const planningMs = phaseDuration(summary, ["preparing", "surveying", "outlining"]);
  const reviewMs = phaseDuration(summary, ["review"]);
  const generationMs = phaseDuration(summary, ["batching"]);
  const coverageMs = phaseDuration(summary, ["coverage"]);
  return (
    <section className="border-b border-border bg-muted/15 px-6 py-3" aria-label="Run throughput">
      <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <Activity className="size-3.5 text-indigo-600" aria-hidden="true" />
          Run throughput
        </span>
        <span><strong className="text-foreground">{duration(summary.elapsedMs)}</strong> elapsed</span>
        <span><strong className="text-foreground">{calls}</strong> Agent call{calls === 1 ? "" : "s"}</span>
        <span><strong className="text-foreground">~{tokens.toLocaleString()}</strong> tokens</span>
        <span title="Elapsed time by phase">
          plan <strong className="text-foreground">{duration(planningMs)}</strong>
          {reviewMs > 0 && <> · review <strong className="text-foreground">{duration(reviewMs)}</strong></>}
          {generationMs > 0 && <> · generate <strong className="text-foreground">{duration(generationMs)}</strong></>}
          {coverageMs > 0 && <> · coverage <strong className="text-foreground">{duration(coverageMs)}</strong></>}
        </span>
        <span>
          cache <strong className="text-foreground">{summary.scoutCacheHits}</strong> hit /{" "}
          <strong className="text-foreground">{summary.scoutCacheMisses}</strong> miss
        </span>
        <span><strong className="text-foreground">{summary.validationRetries}</strong> validation retries</span>
        {summary.approvedPages > 0 && (
          <span>
            <strong className="text-foreground">{summary.successfulPages}</strong>/{summary.approvedPages} Pages
            {summary.failedPages > 0 ? ` (${summary.failedPages} failed)` : ""}
          </span>
        )}
        {summary.pagesPerHour > 0 && (
          <span><strong className="text-foreground">{summary.pagesPerHour.toFixed(1)}</strong> Pages/hour</span>
        )}
        {summary.groupedGenerationCalls > 0 && (
          <span>
            grouped <strong className="text-foreground">{summary.groupedPages}</strong> Pages /{" "}
            <strong className="text-foreground">{summary.groupedGenerationCalls}</strong> calls
            {summary.avoidedGenerationCalls > 0 ? ` (${summary.avoidedGenerationCalls} fewer than single-Page)` : ""}
          </span>
        )}
        {(summary.speculativeAgentCalls > 0 || summary.speculativeCacheHits > 0) && (
          <span>
            scout-ahead <strong className="text-foreground">{summary.speculativeAgentCalls}</strong> calls /{" "}
            <strong className="text-foreground">{summary.speculativeCacheHits}</strong> cache hits ·{" "}
            <strong className="text-foreground">{duration(summary.hiddenPlanningMs)}</strong> hidden
            {summary.speculativeDiscarded > 0 ? ` · ${summary.speculativeDiscarded} discarded` : ""}
          </span>
        )}
      </div>
    </section>
  );
}
