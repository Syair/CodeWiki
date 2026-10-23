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
import type { ConsolidationApplyResult } from "@/lib/wiki/coverage/consolidate-client";
import type { JudgeState } from "./standard-proposal";

/**
 * The judge control (ADR-0015's "an agent judges the proposal"). Runs the
 * Maintenance Agent over the current candidates for a meaning-only sanity
 * check; flags un-check rows and attach the objection.
 */
export function JudgeBar({
  judge,
  decisionReview,
  agents,
  agentId,
  model,
  effort,
  onRun,
  onCancel,
}: {
  judge: JudgeState;
  decisionReview?: { enabled: boolean; mode: "shadow" | "active"; available: boolean };
  agents: DetectedAgent[] | null;
  agentId: string;
  model: string;
  effort: string;
  onRun: () => void;
  onCancel?: () => void;
}) {
  const flagged =
    judge.kind === "done"
      ? [...judge.verdicts.values()].filter((v) => v.verdict === "flag").length
      : 0;
  const decisionActive = decisionReview?.available && decisionReview.mode === "active";
  const disabled = (!decisionActive && (agents === null || !agentId)) || judge.kind === "running";

  return (
    <div className="mb-5 rounded-lg border border-border bg-muted/20 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Sparkles className="size-3.5 text-primary" aria-hidden="true" /> Candidate review
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Review each candidate by meaning using the configuration in Model setup.
            Flagged rows stay listed but are un-checked and carry the objection.
            Reviewers see titles and purposes only — never source.
          </p>
          {decisionReview?.enabled ? <p className="mt-2 text-xs text-muted-foreground">
            {decisionReview.available
              ? decisionActive ? "Decision acceleration enabled; Maintenance Agent is the fallback." : "Decision comparison enabled; Maintenance Agent verdicts are used."
              : "Decision provider unavailable; using the Maintenance Agent."}
          </p> : null}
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
          {judge.kind === "running" ? "Reviewing..." : decisionReview?.enabled ? "Review candidates" : "Review with Agent"}
        </button>
        {judge.kind === "running" && onCancel ? <button type="button" onClick={onCancel}
          className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted">Cancel review</button> : null}
      </div>

      {judge.kind === "error" && (
        <p className="mt-3 flex items-start gap-2 border-t border-red-200 pt-3 text-xs text-red-800 dark:border-red-900 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> {judge.message}
        </p>
      )}

      {judge.kind === "done" && judge.decision ? <p role="status" className="mt-3 text-xs text-muted-foreground">
        {judge.decision.outcome === "accelerated"
          ? `${judge.decision.model} supplied all verdicts; Maintenance Agent skipped.`
          : judge.decision.mode === "shadow"
            ? `Comparison only. Maintenance Agent verdicts used; ${judge.decision.disagreements} disagreements across ${judge.decision.compared} compared candidates.`
            : `Maintenance Agent used. Decision fallback: ${judge.decision.reason ?? "unavailable"}.`}
        {` Decision time: ${judge.decision.decisionMs} ms.`}
      </p> : null}
      {judge.kind === "done" && (
        <p className="mt-3 flex items-start gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          {flagged === 0
            ? "The review endorsed every candidate."
            : `The review flagged ${flagged} candidate${flagged === 1 ? "" : "s"} — flagged rows below are un-checked and show the objection.`}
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
