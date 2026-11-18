"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, LayoutGrid, Loader2 } from "lucide-react";
import type { AgentSelection } from "@/lib/agents/preferences";
import { isRunInFlight } from "@/lib/runs/run-model";
import { referenceUnitKey } from "@/lib/wiki/page/schema";
import type { DraftFeature } from "@/lib/wiki/map-integrator/draft";
import type { MapRunSnapshot, MapRunStep } from "@/lib/wiki/map-generation/map-run";
import {
  approveMapProposal,
  discardMapProposal,
  mapRunClient,
  type MapApproval,
  type MapRunStart,
} from "@/lib/wiki/map-generation/map-run-client";
import type { MapRunTrigger } from "@/lib/wiki/map-generation/prompt";
import type { MapProposalReview } from "@/lib/wiki/map-generation/proposal";
import { Button } from "@/components/ui/button";
import { AgentModelBadge } from "@/components/wiki/agent-model-control";
import { Link, useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";

const STEP_LABEL: Record<MapRunStep, string> = {
  collecting: "Collecting evidence from the repository",
  proposing: "The Agent is reading the source and proposing Features",
  checking: "Checking the proposal against the source",
  review: "The proposal is ready for review",
};

/** What the action is called, by the path that starts it and whether a map exists. */
function actionLabel(trigger: MapRunTrigger, hasMap: boolean): string {
  if (trigger === "discovery") return hasMap ? "Discover Features" : "Generate the Feature map";
  return hasMap ? "Extend the Feature map" : "Generate the Feature map";
}

function Explanation({ trigger, hasMap }: { trigger: MapRunTrigger; hasMap: boolean }) {
  return (
    <p className="mt-1 text-xs leading-5 text-muted-foreground">
      {trigger === "bootstrap"
        ? "An Agent reads the repository and proposes what the app does for its users, one Feature at a time, each with the code that shows it. "
        : hasMap
          ? "An Agent reads the repository and the wiki's Pages and proposes the Features the map does not hold yet, and judges the State chart questions still open. "
          : "An Agent reads the repository and the wiki's Pages and proposes the Feature map. "}
      You review the proposal before anything is written, and no Page is created.
    </p>
  );
}

/**
 * Generate a Feature map proposal, review it and write it. One panel serves
 * both paths: `bootstrap` on a wiki with no Pages and `discovery` on one that
 * has them. The server refuses the path that does not fit the wiki, so the
 * prop only chooses the words and which path is asked for.
 *
 * The run and its proposal live on the server. Leaving the page and coming
 * back finds the proposal still waiting.
 */
export function MapGenerationPanel({
  trigger,
  hasMap,
}: {
  trigger: MapRunTrigger;
  hasMap: boolean;
}) {
  const router = useRouter();
  const { agents, selection, canRun, unavailableReason } = useAgents({ profile: "planning" });
  const [written, setWritten] = useState<MapApproval | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);

  const process = useProcessRun<MapRunSnapshot, MapRunStart>({
    client: mapRunClient,
    label: "Feature map generation run",
    // A proposal that waits for its review is adopted too, not only a run in flight.
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.proposal !== null,
  });
  const snapshot = process.snapshot;
  const running = process.running;
  const proposal = snapshot && snapshot.phase === "complete" ? snapshot.proposal : null;

  const start = async (startSelection: AgentSelection) => {
    setWritten(null);
    setDecisionError(null);
    await process.start({ selection: startSelection, trigger });
  };

  const approve = async (excluded: readonly string[]) => {
    if (!snapshot) return;
    setDeciding(true);
    setDecisionError(null);
    const result = await approveMapProposal(snapshot.id, excluded);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(result.error);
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
    const result = await discardMapProposal(snapshot.id);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(result.error);
      return;
    }
    process.detach();
  };

  const failed = snapshot?.phase === "error" ? snapshot : null;
  const label = actionLabel(trigger, hasMap);

  return (
    <section
      aria-labelledby="map-generation-heading"
      data-map-generation={proposal ? "review" : running ? "running" : written ? "written" : "idle"}
      className="rounded-lg border border-border bg-muted/20 px-4 py-4 text-left"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <LayoutGrid className="size-4 text-primary" aria-hidden="true" />
            <h2 id="map-generation-heading" className="text-sm font-semibold">
              {label}
            </h2>
          </div>
          <Explanation trigger={trigger} hasMap={hasMap} />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {agents === null ? (
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Detecting the Planning Agent...
              </span>
            ) : canRun ? (
              <AgentModelBadge agents={agents} selection={selection} prefix="Planning" framed={false} />
            ) : (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">{unavailableReason}</span>
            )}
            <Link href="/wiki/models" className="text-[11px] font-medium text-primary hover:underline">
              Configure Model Setup
            </Link>
          </div>
        </div>

        {!proposal && (
          <div className="flex shrink-0 items-center gap-2">
            {running && (
              <Button variant="outline" size="sm" onClick={() => void process.cancel()}>
                Cancel
              </Button>
            )}
            <Button size="sm" onClick={() => void start(selection)} disabled={!canRun || running}>
              {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              {running ? "Generating..." : failed ? "Start again" : label}
            </Button>
          </div>
        )}
      </div>

      {running && snapshot && (
        <p
          role="status"
          className="mt-3 flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground"
        >
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          {snapshot.phase === "cancelling" ? "Cancelling. The Feature map is not changed." : `${STEP_LABEL[snapshot.step]}.`}
        </p>
      )}

      {snapshot?.phase === "cancelled" && (
        <p role="status" className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          The run was cancelled. The Feature map is as it was.
        </p>
      )}

      {(failed || process.error) && (
        <p
          role="alert"
          className="mt-3 flex items-start gap-2 border-t border-red-200 pt-3 text-xs text-red-800 dark:border-red-900 dark:text-red-200"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {failed
              ? `The run failed while ${STEP_LABEL[failed.failedStep ?? failed.step].toLowerCase()}. ${failed.error ?? ""} The Feature map is not changed. Start again to retry.`
              : process.error}
          </span>
        </p>
      )}

      {written && (
        <p
          role="status"
          className="mt-3 flex items-start gap-2 border-t border-emerald-200 pt-3 text-xs text-emerald-800 dark:border-emerald-900 dark:text-emerald-200"
        >
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {written.changed
              ? `The Feature map was written: ${written.added} Feature${written.added === 1 ? "" : "s"} added, ${written.features} in all, ${written.captured} Reference${written.captured === 1 ? "" : "s"} captured. `
              : "The Feature map already read that way, so the file was not touched. "}
            The file is on disk and uncommitted.{" "}
            <Link href="/wiki/features" className="font-medium underline underline-offset-2">
              Open the Feature map
            </Link>
          </span>
        </p>
      )}

      {proposal && snapshot && (
        <ProposalReview
          key={snapshot.id}
          snapshot={snapshot}
          proposal={proposal}
          deciding={deciding}
          error={decisionError}
          onApprove={approve}
          onDiscard={discard}
        />
      )}
    </section>
  );
}

function newFeatures(proposal: MapProposalReview): DraftFeature[] {
  return proposal.draft.features.filter((feature) => feature.ref.kind === "new");
}

function ProposalReview({
  snapshot,
  proposal,
  deciding,
  error,
  onApprove,
  onDiscard,
}: {
  snapshot: MapRunSnapshot;
  proposal: MapProposalReview;
  deciding: boolean;
  error: string | null;
  onApprove: (excluded: readonly string[]) => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  const added = newFeatures(proposal);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const kept = added.length - excluded.size;
  const nothing = kept === 0 && proposal.judgments.length === 0;
  const toggle = (key: string) =>
    setExcluded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="mt-4 border-t border-border pt-4" data-map-proposal>
      <h3 className="text-sm font-semibold">Review the proposal</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Nothing is written until you approve. CodeWiki mints the ids and captures the evidence when it writes.
        This run made {snapshot.usage.calls} Agent call{snapshot.usage.calls === 1 ? "" : "s"} (
        {(snapshot.usage.promptTokens + snapshot.usage.outputTokens).toLocaleString("en-US")} tokens
        {snapshot.usage.measuredCalls ? "" : ", estimated"}).
      </p>

      <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {added.length === 0 ? "No new Feature" : `${added.length} new Feature${added.length === 1 ? "" : "s"}`}
      </h4>
      <ul className="mt-2 space-y-2">
        {added.map((feature) => {
          const key = feature.ref.kind === "new" ? feature.ref.key : "";
          const id = `map-proposal-${key}`;
          return (
            <li key={key} className="rounded-md border border-border bg-background px-3 py-2">
              <div className="flex items-start gap-2">
                <input
                  id={id}
                  type="checkbox"
                  className="mt-1"
                  checked={!excluded.has(key)}
                  onChange={() => toggle(key)}
                />
                <div className="min-w-0 flex-1">
                  <label htmlFor={id} className="text-sm font-medium">
                    {feature.name}
                  </label>
                  <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{feature.userGoal}</p>
                  <p className="mt-1 break-words font-mono text-[11px] text-muted-foreground">
                    {feature.evidence.map(referenceUnitKey).join(" · ")}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    State chart: {feature.stateCharts.applicability}. {feature.stateCharts.reason}
                  </p>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {proposal.judgments.length > 0 && (
        <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            State chart questions answered
          </h4>
          <ul className="mt-2 space-y-1 text-xs">
            {proposal.judgments.map((judgment) => (
              <li key={judgment.featureId}>
                <span className="font-medium">{judgment.name}</span>: {judgment.applicability}. {judgment.reason}
              </li>
            ))}
          </ul>
        </>
      )}

      {proposal.chartBudget.deferred.length > 0 && (
        <p className="mt-4 text-xs text-muted-foreground">
          This run proposes at most {proposal.chartBudget.limit} State charts. That is a budget on the run, not a
          judgment: {proposal.chartBudget.deferred.join(", ")} stay undetermined.
        </p>
      )}

      {(proposal.droppedFeatures.length > 0 || proposal.droppedReferences.length > 0) && (
        <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Not proposed</h4>
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
            {proposal.droppedFeatures.map((dropped) => (
              <li key={dropped.key}>
                <span className="font-medium text-foreground">{dropped.name}</span>: {dropped.reason}
              </li>
            ))}
            {proposal.droppedReferences.map((dropped, index) => (
              <li key={index} className="break-words">
                <code className="font-mono text-[11px]">{dropped.reference}</code> ({dropped.feature}): {dropped.reason}
              </li>
            ))}
          </ul>
        </>
      )}

      <details className="mt-4 text-xs">
        <summary className="cursor-pointer font-medium">Checked scope and unknowns</summary>
        <h5 className="mt-2 font-medium">Checked scope</h5>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
          {proposal.draft.checkedScope.map((entry, index) => (
            <li key={index}>{entry}</li>
          ))}
        </ul>
        <h5 className="mt-2 font-medium">Unknowns</h5>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
          {proposal.draft.unknowns.length === 0 ? <li>None recorded.</li> : null}
          {proposal.draft.unknowns.map((entry, index) => (
            <li key={index}>{entry}</li>
          ))}
        </ul>
      </details>

      {error && (
        <p role="alert" className="mt-3 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void onApprove([...excluded])} disabled={deciding || nothing}>
          {deciding ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {nothing ? "Nothing to write" : "Approve and write the Feature map"}
        </Button>
        <Button variant="outline" size="sm" onClick={() => void onDiscard()} disabled={deciding}>
          Discard the proposal
        </Button>
      </div>
    </div>
  );
}
