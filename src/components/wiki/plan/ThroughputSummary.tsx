"use client";

import { Activity, AlertTriangle } from "lucide-react";
import type {
  PlanningRunSummary,
  PlanningStageCost,
} from "@/lib/wiki/planning/planning-throughput";

function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/** Token total with provenance: exact when every call reported provider
 * counts, `~` when all estimated, `≈` when mixed (COD-106). */
function stageTokens(cost: PlanningStageCost): string {
  const total = cost.promptTokens + cost.outputTokens;
  const marker =
    cost.calls === 0 || cost.providerReportedCalls === cost.calls
      ? ""
      : cost.providerReportedCalls === 0
        ? "~"
        : "≈";
  return `${marker}${total.toLocaleString()}`;
}

function toolCallSummary(cost: PlanningStageCost): { total: number; detail: string } {
  const entries = Object.entries(cost.toolCalls);
  return {
    total: entries.reduce((sum, [, count]) => sum + count, 0),
    detail: entries.map(([name, count]) => `${name}: ${count}`).join(", "),
  };
}

/** Per-stage cost drill-down (COD-106). "—" means unobservable (CLI agents
 * cannot report rounds or tool use), never zero. */
function StageCostTable({ summary }: { summary: PlanningRunSummary }) {
  const stages = summary.stageCosts;
  if (!stages || stages.length === 0) return null;
  const anyApi = stages.some((cost) => cost.apiRounds > 0);
  return (
    <details className="mx-auto mt-2 max-w-3xl text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground">
        Cost by stage
      </summary>
      {summary.budgetExhausted && (
        <p className="mt-1.5 flex items-center gap-1.5 text-amber-700 dark:text-amber-500">
          <AlertTriangle className="size-3.5" aria-hidden="true" />
          Tool-round budget exhausted in <strong>{summary.budgetExhausted.stage}</strong>
          {summary.budgetExhausted.unit ? ` (${summary.budgetExhausted.unit})` : ""}
        </p>
      )}
      <div className="mt-1.5 overflow-x-auto">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th className="py-1 pr-3 font-medium">Stage</th>
              <th className="py-1 pr-3 font-medium">Calls</th>
              <th className="py-1 pr-3 font-medium">Tokens</th>
              {anyApi && <th className="py-1 pr-3 font-medium">Rounds</th>}
              {anyApi && <th className="py-1 pr-3 font-medium">Tool calls</th>}
              <th className="py-1 pr-3 font-medium">Retries</th>
              <th className="py-1 pr-3 font-medium">Time</th>
              <th className="py-1 font-medium">Failures</th>
            </tr>
          </thead>
          <tbody>
            {stages.map((cost) => {
              const tools = toolCallSummary(cost);
              const reasonDetail = Object.entries(cost.terminalReasons)
                .map(([reason, count]) => `${reason}: ${count}`)
                .join(", ");
              return (
                <tr key={cost.stage} className="border-b border-border/50">
                  <td className="py-1 pr-3 text-foreground">
                    {cost.stage}
                    {cost.speculativeCalls > 0 ? ` (${cost.speculativeCalls} spec.)` : ""}
                  </td>
                  <td className="py-1 pr-3" title={reasonDetail}>
                    {cost.calls}
                    {cost.avoidedCalls > 0 ? ` (+${cost.avoidedCalls} avoided)` : ""}
                  </td>
                  <td className="py-1 pr-3">{stageTokens(cost)}</td>
                  {anyApi && (
                    <td className="py-1 pr-3">{cost.apiRounds > 0 ? cost.apiRounds : "—"}</td>
                  )}
                  {anyApi && (
                    <td className="py-1 pr-3" title={tools.detail}>
                      {tools.total > 0 ? tools.total : "—"}
                    </td>
                  )}
                  <td className="py-1 pr-3">{cost.retries}</td>
                  <td className="py-1 pr-3">{duration(cost.durationMs)}</td>
                  <td className="py-1">{cost.failures}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(summary.droppedInvocations ?? 0) > 0 && (
        <p className="mt-1 text-muted-foreground">
          {summary.droppedInvocations} further invocation
          {summary.droppedInvocations === 1 ? "" : "s"} not itemized (log bound reached).
        </p>
      )}
    </details>
  );
}

function phaseDuration(summary: PlanningRunSummary, phases: Array<keyof PlanningRunSummary["phaseDurationsMs"]>): number {
  return phases.reduce((total, phase) => total + (summary.phaseDurationsMs[phase] ?? 0), 0);
}

/** How a finished run reads in the recent-runs list. */
function runStatusLabel(status: PlanningRunSummary["status"]): string {
  return status === "completed" ? "completed" : status;
}

/**
 * The Agent that drove a run. Absent for runs recorded before the history list
 * carried one, and for runs that ended before any CLI phase started — "—"
 * rather than a guess, since the current global selection is not what ran.
 */
function runAgentLabel(agent: PlanningRunSummary["agent"]): string {
  if (!agent) return "—";
  return agent.model ? `${agent.id} · ${agent.model}` : agent.id;
}

/**
 * The project's previous runs (COD-95 history), which until now was written and
 * never shown. Four facts each — how it ended, how many Pages landed, how long
 * it took, what drove it — which is what makes the headline run above legible
 * as fast or slow *for this wiki*.
 */
function RecentRuns({ history }: { history: readonly PlanningRunSummary[] }) {
  if (history.length === 0) return null;
  return (
    <details className="mx-auto mt-2 max-w-3xl text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground">
        Recent runs
      </summary>
      <ul className="mt-1.5 space-y-1" aria-label="Recent runs">
        {history.map((run) => (
          <li key={run.runId} className="flex flex-wrap items-center gap-x-3">
            <span className="text-foreground">{runStatusLabel(run.status)}</span>
            <span>
              {run.successfulPages}
              {run.approvedPages > 0 ? `/${run.approvedPages}` : ""} Pages
            </span>
            <span>{duration(run.elapsedMs)}</span>
            <span>{runAgentLabel(run.agent)}</span>
            <time dateTime={run.finishedAt} className="ml-auto tabular-nums">
              {run.finishedAt.slice(0, 16).replace("T", " ")}
            </time>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ThroughputSummary({
  summary,
  history = [],
}: {
  summary: PlanningRunSummary | undefined;
  /** Previous runs for this project, newest first. */
  history?: readonly PlanningRunSummary[];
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
      <StageCostTable summary={summary} />
      <RecentRuns history={history} />
    </section>
  );
}
