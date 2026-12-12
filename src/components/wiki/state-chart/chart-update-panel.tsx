"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import { isRunInFlight } from "@/lib/runs/run-model";
import type { ChartEnhancementSnapshot, ChartEnhancementStep } from "@/lib/wiki/map-generation/chart-enhancement";
import {
  approveChartEnhancement,
  chartEnhancementClient,
  discardChartEnhancement,
  type ChartEnhancementStart,
  type ChartEnhancementWritten,
} from "@/lib/wiki/map-generation/chart-enhancement-client";
import { Button } from "@/components/ui/button";
import { EnhancementReview } from "@/components/wiki/feature-map/chart-enhancement-panel";
import { useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";

const STEP_LABEL: Record<ChartEnhancementStep, string> = {
  reading: "Reading the owner Page and how its evidence reads",
  writing: "The Agent is reading the source and updating the State chart",
  review: "The change is ready for review",
};

/**
 * The update of a State chart whose transitions rest on Stale or Broken
 * evidence, through its owner Page: the chart's states and transitions are
 * the Page's, so the update is a reviewed change to that Page. The review
 * names the chart's change by state and transition id; approving writes the
 * Page only if it is still the one the proposal was built from, and binds the
 * chart's Features again. Discarding leaves the Page untouched.
 */
export function ChartUpdatePanel({ pageId, chartId, ownerTitle }: { pageId: string; chartId: string; ownerTitle: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [written, setWritten] = useState<ChartEnhancementWritten | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);

  const process = useProcessRun<ChartEnhancementSnapshot, ChartEnhancementStart>({
    client: chartEnhancementClient,
    label: "State chart update run",
    // One run per project: adopt it only when it updates this chart, in flight or waiting for its review.
    matches: (snapshot) =>
      snapshot.target.kind === "update" &&
      snapshot.target.pageId === pageId &&
      snapshot.target.chartId === chartId,
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.proposal !== null,
  });
  const { snapshot, running } = process;
  const proposal = snapshot && snapshot.phase === "complete" ? snapshot.proposal : null;
  const active = open || running || proposal !== null || written !== null;
  const { selection, canRun, unavailableReason } = useAgents({ profile: "generation", enabled: active });

  const start = async () => {
    setWritten(null);
    setDecisionError(null);
    await process.start({ selection, pageId, chartId });
  };

  const approve = async () => {
    if (!snapshot || !proposal) return;
    setDeciding(true);
    setDecisionError(null);
    // The approval names the Page revision the diff was shown against.
    const result = await approveChartEnhancement(snapshot.id, proposal.pageRevision);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(describeFailure(result, "The Page update"));
      return;
    }
    setWritten(result.data);
    process.detach();
    // The marks are read again from the Page as it is now.
    router.refresh();
  };

  const discard = async () => {
    if (!snapshot) return;
    setDeciding(true);
    setDecisionError(null);
    const result = await discardChartEnhancement(snapshot.id);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(describeFailure(result, "Discarding the change"));
      return;
    }
    process.detach();
    setOpen(false);
  };

  if (written) {
    return (
      <p role="status" className="mt-2 flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>
          “{written.page.title}” was updated with the chart.{" "}
          {written.binding.state === "failed"
            ? `A Feature could not be linked to it again: ${written.binding.message}`
            : "Every Feature that links the chart still does."}{" "}
          The file is on disk and uncommitted.
        </span>
      </p>
    );
  }

  if (!active) {
    return (
      <Button variant="outline" size="sm" className="mt-2" onClick={() => setOpen(true)}>
        Update this chart
      </Button>
    );
  }

  const failed = snapshot?.phase === "error" ? snapshot : null;

  return (
    <div
      className="mt-2 rounded-md border border-border bg-background px-3 py-3 text-sm"
      data-chart-update={proposal ? "review" : running ? "running" : "idle"}
    >
      {!proposal && (
        <>
          <p className="text-xs leading-5 text-muted-foreground">
            An Agent reads the source behind the marked transitions and updates this chart on “{ownerTitle}”. You
            review the change to the Page before anything is written.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => void start()} disabled={!canRun || running}>
              {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              {running ? "Updating..." : failed ? "Start again" : "Update the chart"}
            </Button>
            {running ? (
              <Button variant="outline" size="sm" onClick={() => void process.cancel()}>
                Cancel
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                Close
              </Button>
            )}
          </div>
          {!canRun && unavailableReason && (
            <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">{unavailableReason}</p>
          )}
        </>
      )}

      {running && snapshot && (
        <p role="status" className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          {snapshot.phase === "cancelling" ? "Cancelling. The Page is not changed." : `${STEP_LABEL[snapshot.step]}.`}
        </p>
      )}

      {(failed || process.error) && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {failed
              ? `The run failed while ${STEP_LABEL[failed.failedStep ?? failed.step].toLowerCase()}. ${failed.error ?? ""} The Page is not changed.`
              : process.error}
          </span>
        </p>
      )}

      {proposal && snapshot && (
        <EnhancementReview
          key={snapshot.id}
          kind="update"
          proposal={proposal}
          chartId={chartId}
          deciding={deciding}
          error={decisionError}
          onApprove={approve}
          onDiscard={discard}
        />
      )}
    </div>
  );
}
