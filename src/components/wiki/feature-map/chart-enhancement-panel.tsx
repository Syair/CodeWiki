"use client";

import { useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, TriangleAlert } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import { isRunInFlight } from "@/lib/runs/run-model";
import { diffHunks, diffLines } from "@/lib/util/line-diff";
import type {
  ChartEnhancementProposal,
  ChartEnhancementSnapshot,
  ChartEnhancementStep,
} from "@/lib/wiki/map-generation/chart-enhancement";
import {
  approveChartEnhancement,
  chartEnhancementClient,
  discardChartEnhancement,
  type ChartEnhancementStart,
  type ChartEnhancementWritten,
} from "@/lib/wiki/map-generation/chart-enhancement-client";
import { retryFailedBinding } from "@/lib/wiki/map-integrator/binding-client";
import { isUnchangedChart, type StateChartDiff, type StateChartPartChange } from "@/lib/wiki/page/state-chart-diff";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";

const STEP_LABEL: Record<ChartEnhancementStep, string> = {
  reading: "Reading the Page and the Feature",
  writing: "The Agent is reading the source and writing the State chart",
  review: "The change is ready for review",
};

/**
 * The State chart enhancement of one pending chart link: start it for a Page
 * the Feature already has, review the Page change as a diff, and write it.
 *
 * It never creates a Page and never rewrites one unseen: the run stops at a
 * proposal, the diff is against the Page as it was when the proposal was
 * built, and an approval names that revision, so a Page that changed since is
 * refused. Discarding leaves the Page untouched.
 */
export function ChartEnhancementPanel({
  featureId,
  description,
  pages,
}: {
  featureId: string;
  /** The pending link's description: the chart the Feature waits for. */
  description: string;
  /** The Pages the Feature links, any of which can hold the chart. */
  pages: readonly { id: string; title: string }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pageId, setPageId] = useState(pages[0]?.id ?? "");
  const [written, setWritten] = useState<ChartEnhancementWritten | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);

  const process = useProcessRun<ChartEnhancementSnapshot, ChartEnhancementStart>({
    client: chartEnhancementClient,
    label: "State chart enhancement run",
    // One run per project: adopt it only when it is this link's, in flight or waiting for its review.
    matches: (snapshot) =>
      snapshot.target.kind === "add" &&
      snapshot.target.featureId === featureId &&
      snapshot.target.description === description,
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.proposal !== null,
  });
  const snapshot = process.snapshot;
  const running = process.running;
  const proposal = snapshot && snapshot.phase === "complete" ? snapshot.proposal : null;
  const active = open || running || proposal !== null || written !== null;
  const { selection, canRun, unavailableReason } = useAgents({ profile: "generation", enabled: active });

  if (pages.length === 0) {
    return (
      <p className="mt-1 text-[13px] text-muted-foreground">
        No Page of this Feature can hold the chart yet. A Page that is written for the Feature is asked for it.
      </p>
    );
  }

  const start = async () => {
    setWritten(null);
    setDecisionError(null);
    await process.start({ selection, pageId, featureId, description });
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

  if (!active) {
    return (
      <Button variant="outline" size="sm" className="mt-1.5" onClick={() => setOpen(true)}>
        Add this chart to a Page
      </Button>
    );
  }

  const failed = snapshot?.phase === "error" ? snapshot : null;
  const selectId = `chart-enhancement-page-${featureId}-${description.length}`;

  return (
    <div
      className="mt-2 rounded-md border border-border bg-background px-3 py-3 text-sm"
      data-chart-enhancement={proposal ? "review" : running ? "running" : written ? "written" : "idle"}
    >
      {!proposal && !written && (
        <>
          <p className="text-xs leading-5 text-muted-foreground">
            An Agent reads the source and adds this State chart to the Page you choose. You review the change to
            the Page before anything is written.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <div className="min-w-0">
              <label htmlFor={selectId} className="block text-xs font-medium">
                Page
              </label>
              <select
                id={selectId}
                value={pageId}
                onChange={(event) => setPageId(event.target.value)}
                disabled={running}
                className="mt-0.5 max-w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
              >
                {pages.map((page) => (
                  <option key={page.id} value={page.id}>
                    {page.title}
                  </option>
                ))}
              </select>
            </div>
            <Button size="sm" onClick={() => void start()} disabled={!canRun || running}>
              {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              {running ? "Writing..." : failed ? "Start again" : "Write the State chart"}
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

      {snapshot?.phase === "cancelled" && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          The run was cancelled. The Page is as it was.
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
          kind="add"
          proposal={proposal}
          chartId={snapshot.target.chartId}
          deciding={deciding}
          error={decisionError}
          onApprove={approve}
          onDiscard={discard}
        />
      )}

      {written && <Written written={written} />}
    </div>
  );
}

const CHANGE_WORD: Record<StateChartPartChange["change"], string> = {
  added: "Added",
  removed: "Removed",
  changed: "Changed",
};

/** The chart's change by state and transition id: what a line diff of its model cannot say plainly. */
function ChartChanges({ diff }: { diff: StateChartDiff }) {
  if (isUnchangedChart(diff)) {
    return <p className="mt-2 text-xs text-muted-foreground">The chart itself is unchanged: only the prose around it changes.</p>;
  }
  const parts = (label: string, changes: readonly StateChartPartChange[]) =>
    changes.length > 0 && (
      <li>
        <span className="font-medium">{label}: </span>
        {changes.map((part, index) => (
          <span key={part.id} data-chart-change={part.change}>
            {index > 0 && "; "}
            {CHANGE_WORD[part.change]} <code className="font-mono">{part.id}</code>
            {part.change === "changed" && ` (${part.fields.join(", ")})`}
          </span>
        ))}
      </li>
    );
  return (
    <ul className="mt-2 space-y-1 text-xs" data-chart-changes aria-label="Changes to the State chart">
      {diff.fields.length > 0 && (
        <li>
          <span className="font-medium">Chart: </span>
          {diff.fields.join(", ")}
        </li>
      )}
      {parts("States", diff.states)}
      {parts("Transitions", diff.transitions)}
    </ul>
  );
}

/** The review of a proposed chart, added or updated: its change by id, then the Page's lines. */
export function EnhancementReview({
  kind,
  proposal,
  chartId,
  deciding,
  error,
  onApprove,
  onDiscard,
}: {
  kind: "add" | "update";
  proposal: ChartEnhancementProposal;
  chartId: string;
  deciding: boolean;
  error: string | null;
  onApprove: () => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  const { hunks, added, removed } = useMemo(() => {
    const lines = diffLines(proposal.before, proposal.after);
    return {
      hunks: diffHunks(lines),
      added: lines.filter((line) => line.kind === "added").length,
      removed: lines.filter((line) => line.kind === "removed").length,
    };
  }, [proposal.before, proposal.after]);

  return (
    <div data-chart-enhancement-review>
      <h5 className="text-sm font-semibold">Review the change to “{proposal.title}”</h5>
      <p className="mt-1 text-xs text-muted-foreground">
        The State chart <code className="font-mono">{chartId}</code> is {kind === "add" ? "added to" : "updated on"} this
        Page: {added} line
        {added === 1 ? "" : "s"} added, {removed} removed. Nothing is written until you approve, and discarding
        leaves the Page as it is.
      </p>
      <ChartChanges diff={proposal.chart} />
      <div
        role="group"
        aria-label={`Changes to ${proposal.title}`}
        tabIndex={0}
        className="mt-2 max-h-96 overflow-auto rounded-md border border-border bg-muted/20 font-mono text-[11px] leading-5 focus-visible:ring-2 focus-visible:ring-ring"
      >
        {hunks.map((hunk, index) =>
          hunk.kind === "skipped" ? (
            <p key={index} className="border-y border-border bg-muted/50 px-2 text-muted-foreground">
              {hunk.count} unchanged line{hunk.count === 1 ? "" : "s"}
            </p>
          ) : (
            <div key={index}>
              {hunk.lines.map((line, at) => (
                <div
                  key={at}
                  data-diff-line={line.kind}
                  className={`flex gap-2 whitespace-pre-wrap break-words px-2 ${
                    line.kind === "added"
                      ? "bg-emerald-100/70 dark:bg-emerald-950/50"
                      : line.kind === "removed"
                        ? "bg-red-100/70 dark:bg-red-950/50"
                        : ""
                  }`}
                >
                  <span aria-hidden="true" className="w-3 shrink-0 select-none text-muted-foreground">
                    {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                  </span>
                  <span className="sr-only">
                    {line.kind === "added" ? "Added: " : line.kind === "removed" ? "Removed: " : ""}
                  </span>
                  <span className="min-w-0 flex-1">{line.text || " "}</span>
                </div>
              ))}
            </div>
          ),
        )}
      </div>

      {error && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void onApprove()} disabled={deciding}>
          {deciding ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          Approve and update the Page
        </Button>
        <Button variant="outline" size="sm" onClick={() => void onDiscard()} disabled={deciding}>
          Discard the change
        </Button>
      </div>
    </div>
  );
}

/** What an approval wrote. A chart that could not be linked says so, and is retried by itself. */
function Written({ written }: { written: ChartEnhancementWritten }) {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);
  const [bound, setBound] = useState(written.binding.state === "bound");
  const [error, setError] = useState<string | null>(null);

  if (bound) {
    return (
      <p role="status" className="flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>
          “{written.page.title}” was updated and the State chart is linked to this Feature. The files are on disk
          and uncommitted.
        </span>
      </p>
    );
  }
  const { binding } = written;
  if (binding.state !== "failed") return null;

  const retry = async () => {
    setRetrying(true);
    setError(null);
    const result = await retryFailedBinding(binding.retry);
    setRetrying(false);
    if (!result.ok) {
      setError(describeFailure(result, "Binding"));
      return;
    }
    setBound(true);
    router.refresh();
  };

  return (
    <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-100">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600" aria-hidden="true" />
      <div>
        <p>
          “{written.page.title}” was updated, and the State chart is not linked to this Feature yet.{" "}
          {error ?? binding.message}
        </p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => void retry()} disabled={retrying}>
          {retrying ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          Retry binding
        </Button>
      </div>
    </div>
  );
}
