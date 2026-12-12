"use client";

import {
  AlertTriangle,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { PlanImpactEstimate } from "@/lib/wiki/planning/coverage-estimate";
import type { AgentChoice } from "../use-agents";
import { Link } from "../project-link";
import type { PlanningDecisionAction } from "@/lib/wiki/planning/planning-client";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

type BatchSummary = {
  gapsConsidered: number;
  slicesAnalyzed: number;
  areasAnalyzed: number;
};

type Props = {
  /** The Planning Agent that re-proposes. */
  choice: AgentChoice;
  writing?: AgentChoice;
  singleFeature?: boolean;
  busy: boolean;
  approvalBlocked: boolean;
  keepCount: number;
  newConcept: string;
  impact: PlanImpactEstimate | null;
  batch: BatchSummary | undefined;
  decisions: OutlineStateSnapshot["planningDecisions"];
  onChangeNewConcept: (value: string) => void;
  onAddPage: () => void;
  onRepropose: () => void;
  onCancel: () => void;
  onApprove: () => void;
  onDecision: (action: PlanningDecisionAction) => void;
};

/**
 * The proposal-action Module owns the review footer's command surface and
 * impact summary. It receives commands, not mutation endpoints.
 */
export function ReviewActionBar({
  choice,
  writing = choice,
  singleFeature,
  busy,
  approvalBlocked,
  keepCount,
  newConcept,
  impact,
  batch,
  decisions,
  onChangeNewConcept,
  onAddPage,
  onRepropose,
  onCancel,
  onApprove,
  onDecision,
}: Props) {
  return (
    <div className="border-t border-border bg-background/80 p-3 backdrop-blur">
      {!singleFeature && <div className="flex items-center gap-2">
        <Plus className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          placeholder="Add a page concept…"
          value={newConcept}
          onChange={(event) => onChangeNewConcept(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && onAddPage()}
          className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-2 focus:ring-ring/40"
        />
      </div>}

      <div className="mt-3 grid grid-cols-2 gap-2">
        {!singleFeature && <button
          onClick={onRepropose}
          disabled={busy || !choice.canRun}
          className="flex items-center justify-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className="size-3" />
          Re-propose
        </button>}
        <button
          onClick={onCancel}
          disabled={busy}
          className="rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          Discard
        </button>
      </div>

      {impact && (
        <div className="mt-3 rounded-md border border-indigo-200 bg-indigo-50/60 px-2.5 py-2 text-[11px] text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-100">
          <div className="flex items-center justify-between font-medium">
            <span>Estimated impact</span>
            <span className="tabular-nums">
              ~{impact.estimatedGain} of {impact.targetTotal} gaps
            </span>
          </div>
          {batch && (
            <p className="mt-1 text-indigo-700/80 dark:text-indigo-300/80">
              Considered {batch.gapsConsidered} gap
              {batch.gapsConsidered === 1 ? "" : "s"} · analyzed{" "}
              {batch.slicesAnalyzed} slice
              {batch.slicesAnalyzed === 1 ? "" : "s"} across {batch.areasAnalyzed}{" "}
              Area{batch.areasAnalyzed === 1 ? "" : "s"}
              {impact.crossAreaFlows > 0
                ? ` · ${impact.crossAreaFlows} cross-Area Flow${
                    impact.crossAreaFlows === 1 ? "" : "s"
                  }`
                : ""}
            </p>
          )}
          {impact.unaddressed.length > 0 && (
            <p className="mt-1 text-indigo-700/80 dark:text-indigo-300/80">
              {impact.unaddressed.length} target gap
              {impact.unaddressed.length === 1 ? "" : "s"} not addressed by any
              kept page.
            </p>
          )}
          <p className="mt-1 text-[10px] text-indigo-700/70 dark:text-indigo-300/60">
            From advisory references — the actual change is measured after
            generation.
          </p>
        </div>
      )}

      {decisions.length > 0 && (
        <details className="mt-3 rounded-md border border-border bg-background p-2 text-[11px]">
          <summary className="cursor-pointer font-medium">
            {decisions.length} hidden decision{decisions.length === 1 ? "" : "s"}
          </summary>
          <ul className="mt-2 space-y-2">
            {decisions.map((decision) => (
              <li key={decision.key} className="rounded bg-muted/40 p-2">
                <div className="font-medium">{decision.title}</div>
                <div className="text-muted-foreground">
                  {decision.reason} ·{" "}
                  {new Date(decision.createdAt).toLocaleDateString()}
                  {decision.matchedPageId
                    ? ` · Page ${decision.matchedPageId}`
                    : ""}
                </div>
                <button
                  type="button"
                  onClick={() => onDecision({ op: "restore", key: decision.key })}
                  className="mt-1 font-medium text-primary hover:underline"
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => onDecision({ op: "clear" })}
            className="mt-2 text-muted-foreground hover:text-foreground hover:underline"
          >
            Clear all
          </button>
        </details>
      )}

      <button
        onClick={onApprove}
        disabled={busy || approvalBlocked || keepCount === 0 || !writing.canRun}
        className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="size-3 animate-spin" />
        ) : (
          <Sparkles className="size-3" />
        )}
        Approve {keepCount} page{keepCount === 1 ? "" : "s"}
      </button>
      {!writing.canRun && (
        <p className="mt-2 flex items-start gap-1 text-[10px] text-amber-700 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 size-2.5 shrink-0" />
          {writing.unavailableReason}
          <Link href="/wiki/models" className="shrink-0 underline">Open Model setup</Link>
        </p>
      )}
    </div>
  );
}
