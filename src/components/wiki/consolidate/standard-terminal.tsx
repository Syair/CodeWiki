"use client";

/**
 * Standard Consolidation's two non-review views: the judge control that runs
 * before approval, and the terminal report that replaces the proposal once the
 * approved ops are on disk.
 */

import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Sparkles,
} from "lucide-react";
import { AgentModelBadge } from "../agent-model-control";
import type { Agent as DetectedAgent } from "../use-agents";
import type { ConsolidationApplyResult } from "@/lib/wiki/consolidate-client";
import type { JudgeState } from "./standard-proposal";

/**
 * The judge control (ADR-0015's "an agent judges the proposal"). Runs the
 * Maintenance Agent over the current candidates for a meaning-only sanity
 * check; flags un-check rows and attach the objection.
 */
export function JudgeBar({
  judge,
  agents,
  agentId,
  model,
  effort,
  onRun,
}: {
  judge: JudgeState;
  agents: DetectedAgent[] | null;
  agentId: string;
  model: string;
  effort: string;
  onRun: () => void;
}) {
  const flagged =
    judge.kind === "done"
      ? [...judge.verdicts.values()].filter((v) => v.verdict === "flag").length
      : 0;
  const disabled = agents === null || !agentId || judge.kind === "running";

  return (
    <div className="mb-5 rounded-lg border border-border bg-muted/20 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Sparkles className="size-3.5 text-primary" aria-hidden="true" /> Agent review
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Ask the Maintenance Agent to sanity-check each candidate by meaning.
            Flagged rows stay listed but are un-checked and carry the objection.
            The Agent sees titles and purposes only — never source.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {agents === null ? (
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> Detecting Maintenance Agent...
              </span>
            ) : agentId ? (
              <AgentModelBadge
                agents={agents}
                agentId={agentId}
                model={model}
                effort={effort}
                prefix="Maintenance"
                framed={false}
              />
            ) : (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                No configured Agent is available.
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onRun}
          disabled={disabled}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium shadow-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          {judge.kind === "running" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
          {judge.kind === "running" ? "Reviewing..." : "Review with Agent"}
        </button>
      </div>

      {judge.kind === "error" && (
        <p className="mt-3 flex items-start gap-2 border-t border-red-200 pt-3 text-xs text-red-800 dark:border-red-900 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> {judge.message}
        </p>
      )}

      {judge.kind === "done" && (
        <p className="mt-3 flex items-start gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          {flagged === 0
            ? "The Agent endorsed every candidate."
            : `The Agent flagged ${flagged} candidate${flagged === 1 ? "" : "s"} — flagged rows below are un-checked and show the objection.`}
        </p>
      )}
    </div>
  );
}

export function DoneView({
  result,
  onBack,
}: {
  result: ConsolidationApplyResult;
  onBack: () => void;
}) {
  const { merged, reparented, failed } = result.results;
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 dark:border-emerald-900 dark:bg-emerald-950/40">
        <CheckCircle2 className="mt-0.5 size-4 text-emerald-600 dark:text-emerald-400" />
        <div className="text-sm">
          <p className="font-medium text-emerald-900 dark:text-emerald-100">
            Consolidation applied.
          </p>
          <p className="mt-0.5 text-emerald-800 dark:text-emerald-200">
            {merged.length} merged · {reparented.length} re-parented
            {failed.length > 0 ? ` · ${failed.length} failed` : ""}.
          </p>
          <p className="mt-1 text-xs text-emerald-700/80 dark:text-emerald-300/80">
            Changes are on disk, uncommitted — review the diff and commit when you&apos;re happy.
          </p>
        </div>
      </div>

      {failed.length > 0 && (
        <ul className="space-y-1 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          {failed.map((f, i) => (
            <li key={i}>
              <span className="font-mono">{f.op}</span> — {f.error}
            </li>
          ))}
        </ul>
      )}

      <button
        onClick={onBack}
        className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        Done — back to wiki <ArrowRight className="size-3" />
      </button>
    </div>
  );
}
