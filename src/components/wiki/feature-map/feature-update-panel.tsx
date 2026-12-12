"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import type { TokenBucket } from "@/lib/agents/token-usage";
import { describeFailure } from "@/lib/http/action-result";
import { isRunInFlight } from "@/lib/runs/run-model";
import type {
  FeatureUpdateProposal,
  FeatureUpdateSnapshot,
  FeatureUpdateStep,
  StaleEvidence,
} from "@/lib/wiki/map-generation/feature-update";
import {
  approveFeatureUpdate,
  discardFeatureUpdate,
  featureUpdateClient,
  type FeatureUpdateStart,
} from "@/lib/wiki/map-generation/feature-update-client";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";
import { OPEN_ADD_REFERENCE_EVENT } from "./structural-repair-panel";

const STEP_LABEL: Record<FeatureUpdateStep, string> = {
  judging: "Judging the Feature's evidence against the code",
  proposing: "The Agent is reading the changed code",
  review: "The update is ready for review",
};

const OUTCOME_LABEL: Record<FeatureUpdateProposal["outcome"], string> = {
  corrected: "The Agent proposes new text for this Feature.",
  "still-true": "The Agent finds the Feature's text still true. Approving captures its evidence again and changes no text.",
  structural:
    "The Agent finds a change an update of the text cannot make. Nothing can be approved here: the Feature needs a " +
    "structural repair, a change of its References, its links or the Feature itself.",
};

/** What the last run was for and what it cost, kept after the run is released. */
type RunRecord = { stale: StaleEvidence[]; usage: TokenBucket };

/**
 * The update of one Feature whose own Map evidence reads Stale: an Agent
 * judges the changed code, the reviewer reads the proposed text as a diff,
 * and an approval writes it through the Map integrator, capturing this
 * Feature's evidence again and no other's. Discarding writes nothing.
 */
export function FeatureUpdatePanel({ featureId }: { featureId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [written, setWritten] = useState<RunRecord | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);

  const process = useProcessRun<FeatureUpdateSnapshot, FeatureUpdateStart>({
    client: featureUpdateClient,
    label: "Feature update run",
    // One run per project: adopt it only when it is this Feature's, in flight or waiting for its review.
    matches: (snapshot) => snapshot.featureId === featureId,
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.proposal !== null,
  });
  const snapshot = process.snapshot;
  const running = process.running;
  const proposal = snapshot && snapshot.phase === "complete" ? snapshot.proposal : null;
  const active = open || running || proposal !== null || written !== null;
  const { selection, canRun, unavailableReason } = useAgents({ profile: "generation", enabled: active });

  const start = async () => {
    setWritten(null);
    setDecisionError(null);
    await process.start({ selection, featureId });
  };

  const approve = async () => {
    if (!snapshot || !proposal || !snapshot.baseRevision) return;
    setDeciding(true);
    setDecisionError(null);
    // The approval names the map revision the review was shown against.
    const result = await approveFeatureUpdate(snapshot.id, snapshot.baseRevision);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(describeFailure(result, "The Feature update"));
      return;
    }
    setWritten({ stale: snapshot.stale, usage: snapshot.usage });
    process.detach();
    router.refresh();
  };

  const discard = async () => {
    if (!snapshot) return;
    setDeciding(true);
    setDecisionError(null);
    const result = await discardFeatureUpdate(snapshot.id);
    setDeciding(false);
    if (!result.ok) {
      setDecisionError(describeFailure(result, "Discarding the update"));
      return;
    }
    process.detach();
    setOpen(false);
  };

  if (!active) {
    return (
      <Button variant="outline" size="sm" className="mt-2" onClick={() => setOpen(true)}>
        Update this Feature
      </Button>
    );
  }

  const failed = snapshot?.phase === "error" ? snapshot : null;

  return (
    <div
      className="mt-2 rounded-md border border-border bg-background px-3 py-3 text-sm"
      data-feature-update={proposal ? "review" : running ? "running" : written ? "written" : "idle"}
    >
      {!proposal && !written && (
        <>
          <p className="text-xs leading-5 text-muted-foreground">
            An Agent reads the code this Feature cites as it is now, and says whether what the Feature says of
            itself still holds. You review the answer before anything is written. It cannot change the Feature&apos;s
            References, links or name.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => void start()} disabled={!canRun || running}>
              {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              {running ? "Checking..." : failed ? "Start again" : "Check against the code"}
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
          {snapshot.phase === "cancelling" ? "Cancelling. The map is not changed." : `${STEP_LABEL[snapshot.step]}.`}
        </p>
      )}

      {snapshot?.phase === "cancelled" && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          The run was cancelled. The Feature map is as it was.
        </p>
      )}

      {(failed || process.error) && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {failed
              ? `The run failed while ${STEP_LABEL[failed.failedStep ?? failed.step].toLowerCase()}. ${failed.error ?? ""} The map is not changed.`
              : process.error}
          </span>
        </p>
      )}

      {proposal && snapshot && (
        <div data-feature-update-review>
          <h5 className="text-sm font-semibold">Review the update</h5>
          <p className="mt-1 text-xs text-muted-foreground">{OUTCOME_LABEL[proposal.outcome]}</p>
          <p className="mt-2 text-xs">
            <span className="font-medium">The Agent&apos;s reason: </span>
            {proposal.reason}
          </p>
          {proposal.outcome === "structural" && (
            <p className="mt-2 text-xs" data-feature-update-structural>
              When the Feature needs code it does not cite, add that code as a Reference, then check the Feature
              again.{" "}
              <button
                type="button"
                className="font-medium underline underline-offset-2"
                onClick={() => window.dispatchEvent(new CustomEvent(OPEN_ADD_REFERENCE_EVENT, { detail: featureId }))}
              >
                Add a Reference
              </button>
            </p>
          )}
          {proposal.change && proposal.change.fields.length > 0 && (
            <dl className="mt-2 space-y-1.5 text-xs">
              {proposal.change.fields.map((change) => (
                <div key={change.field}>
                  <dt className="font-medium">{change.field}</dt>
                  <dd className="break-words text-muted-foreground">
                    <span className="sr-only">Before: </span>
                    <del className="decoration-red-500/70">{change.before}</del>
                  </dd>
                  <dd className="break-words">
                    <span className="sr-only">After: </span>
                    <ins className="no-underline">{change.after}</ins>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <RunFacts record={snapshot} />

          {decisionError && (
            <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              {decisionError}
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {proposal.draft && (
              <Button size="sm" onClick={() => void approve()} disabled={deciding}>
                {deciding ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                {proposal.outcome === "corrected" ? "Approve the new text" : "Approve and capture again"}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => void discard()} disabled={deciding}>
              {proposal.draft ? "Discard the update" : "Close"}
            </Button>
          </div>
        </div>
      )}

      {written && (
        <div role="status" className="text-xs text-emerald-800 dark:text-emerald-200">
          <p className="flex items-start gap-2">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            The Feature was updated and its evidence captured again. The map is on disk and uncommitted.
          </p>
          <RunFacts record={written} />
        </div>
      )}
    </div>
  );
}

/** Why the run ran and what it cost: the evidence that read Stale, and the Agent's calls and tokens. */
function RunFacts({ record }: { record: RunRecord }) {
  const { stale, usage } = record;
  return (
    <div className="mt-2 text-[11px] text-muted-foreground" data-feature-update-run>
      {stale.length > 0 && (
        <>
          <p>Ran because this evidence read Stale:</p>
          <ul className="mt-0.5 list-disc pl-4">
            {stale.map((entry) => (
              <li key={entry.reference} className="break-words font-mono">
                {entry.reference}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-1">
        {usage.calls} Agent {usage.calls === 1 ? "call" : "calls"}, {usage.promptTokens.toLocaleString("en")} tokens
        in, {usage.outputTokens.toLocaleString("en")} out
        {/* A call whose Agent reported no usage is counted from its text, so the sum is an estimate. */}
        {(usage.measuredCalls ?? 0) < usage.calls ? " (estimated)" : ""}.
      </p>
    </div>
  );
}
