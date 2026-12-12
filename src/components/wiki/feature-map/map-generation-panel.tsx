"use client";

import { useState } from "react";
import { reviewUnknowns, type UnknownReview } from "@/lib/wiki/feature-map/unknowns";
import { SavedUnknowns, UnknownEditor } from "./unknown-review";
import { AlertCircle, CheckCircle2, LayoutGrid, Loader2 } from "lucide-react";
import type { AgentSelection } from "@/lib/agents/preferences";
import { isRunInFlight } from "@/lib/runs/run-model";
import {
  isEmptyDiff,
  type DomainChange,
  type FeatureChange,
  type FieldChange,
  type ListChange,
  type RemovalKind,
} from "@/lib/wiki/map-integrator/diff";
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
  questions,
}: {
  trigger: MapRunTrigger;
  hasMap: boolean;
  questions?: { revision: string; active: string[] };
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

  const approve = async (excluded: readonly string[], unknownReviews: UnknownReview[]) => {
    if (!snapshot?.baseRevision) return;
    setDeciding(true);
    setDecisionError(null);
    // The approval names the map revision this review was shown against.
    const result = await approveMapProposal(snapshot.id, snapshot.baseRevision, excluded, unknownReviews);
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
            {written.handOversStored > 0 &&
              `${written.handOversStored} Hand-over${written.handOversStored === 1 ? "" : "s"} to another member's Feature ${written.handOversStored === 1 ? "was" : "were"} stored in the Workspace. `}
            The file is on disk and uncommitted.{" "}
            <Link href="/wiki/features" className="font-medium underline underline-offset-2">
              Open the Feature map
            </Link>
          </span>
        </p>
      )}
      {written?.handOverProblem && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {written.handOverProblem}
        </p>
      )}

      {!proposal && !running && questions && questions.active.length > 0 && (
        <SavedUnknowns key={questions.revision} {...questions} />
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

const REMOVAL_LABEL: Record<RemovalKind, string> = {
  removed: "Removed",
  split: "Removed: split",
  merged: "Removed: merged",
  replaced: "Removed: replaced",
};

const KIND_BADGE = {
  added: "border-emerald-300 text-emerald-800 dark:border-emerald-800 dark:text-emerald-200",
  changed: "border-amber-300 text-amber-800 dark:border-amber-800 dark:text-amber-200",
  removed: "border-red-300 text-red-800 dark:border-red-800 dark:text-red-200",
} as const;

function Badge({ kind, children }: { kind: keyof typeof KIND_BADGE; children: React.ReactNode }) {
  return (
    <span className={`shrink-0 rounded border px-1.5 py-px text-[11px] font-medium ${KIND_BADGE[kind]}`}>
      {children}
    </span>
  );
}

function Fields({ fields }: { fields: readonly FieldChange[] }) {
  if (fields.length === 0) return null;
  return (
    <dl className="mt-1 space-y-1 text-xs">
      {fields.map((change) => (
        <div key={change.field}>
          <dt className="font-medium">{change.field}</dt>
          <dd className="break-words text-muted-foreground">
            <del className="decoration-red-500/70">{change.before}</del>
          </dd>
          <dd className="break-words">
            <ins className="no-underline">{change.after}</ins>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ListLines({ label, change, mono }: { label: string; change: ListChange; mono?: boolean }) {
  if (change.added.length === 0 && change.removed.length === 0) return null;
  const text = mono ? "break-words font-mono text-[11px]" : "break-words";
  return (
    <div className="mt-1 text-xs">
      <p className="font-medium">{label}</p>
      <ul className="mt-0.5 space-y-0.5">
        {change.added.map((entry) => (
          <li key={`+${entry}`} className={text}>
            <span aria-hidden="true">+ </span>
            <span className="sr-only">Added: </span>
            {entry}
          </li>
        ))}
        {change.removed.map((entry) => (
          <li key={`-${entry}`} className={`${text} text-muted-foreground line-through decoration-red-500/70`}>
            <span aria-hidden="true">- </span>
            <span className="sr-only">Removed: </span>
            {entry}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One Feature of the diff. The checkbox keeps it in what an approval writes. */
function FeatureItem({
  change,
  kept,
  corrected,
  onToggle,
}: {
  change: FeatureChange;
  kept: boolean;
  /** Why the proposal replaces text of this Feature, when it does. */
  corrected?: string;
  onToggle: () => void;
}) {
  const id = `map-proposal-${change.item.replace(/[^a-zA-Z0-9-]/g, "-")}`;
  return (
    <li className="rounded-md border border-border bg-background px-3 py-2" data-map-diff={change.kind}>
      <div className="flex items-start gap-2">
        <input id={id} type="checkbox" className="mt-1" checked={kept} onChange={onToggle} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <label htmlFor={id} className="text-sm font-medium">
              {change.name}
            </label>
            <Badge kind={change.kind}>
              {change.kind === "added" ? "Added" : change.kind === "changed" ? "Changed" : REMOVAL_LABEL[change.how]}
            </Badge>
          </div>
          {change.kind === "added" && (
            <>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{change.userGoal}</p>
              {change.domain && <p className="mt-1 text-[11px] text-muted-foreground">Feature domain: {change.domain}</p>}
              <p className="mt-1 break-words font-mono text-[11px] text-muted-foreground">
                {change.evidence.join(" · ")}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">State chart: {change.stateChart}</p>
              {change.links.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                  {change.links.map((link) => (
                    <li key={link} className="break-words">
                      {link}
                    </li>
                  ))}
                </ul>
              )}
              {change.replaces.length > 0 && (
                <p className="mt-1 text-[11px]">Takes the place of: {change.replaces.join(", ")}</p>
              )}
            </>
          )}
          {change.kind === "changed" && (
            <>
              <Fields fields={change.fields} />
              <ListLines label="Map evidence" change={change.evidence} mono />
              <ListLines label="Links" change={change.links} />
              {corrected && <p className="mt-1 text-xs text-muted-foreground">Corrected because: {corrected}</p>}
              {change.reverified && (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Every Reference of this Feature is captured by this write.
                </p>
              )}
            </>
          )}
          {change.kind === "removed" && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {change.how === "removed"
                ? "This Feature leaves the map, and nothing takes its place. Its id is never used again."
                : `This Feature leaves the map. In its place: ${change.successors.join(", ")}. Its id is never used again.`}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}

function DomainItem({ change }: { change: DomainChange }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs" data-map-diff={change.kind}>
      <Badge kind={change.kind}>
        {change.kind === "added" ? "Added" : change.kind === "changed" ? "Changed" : "Removed"}
      </Badge>
      <span className="font-medium">{change.name}</span>
      {change.kind === "added" && change.parent && <span className="text-muted-foreground">inside {change.parent}</span>}
      {change.kind === "changed" && (
        <span className="text-muted-foreground">
          {change.fields.map((entry) => `${entry.field}: ${entry.before} -> ${entry.after}`).join("; ")}
        </span>
      )}
    </li>
  );
}

const GROUPS = [
  { kind: "added", title: (n: number) => `${n} Feature${n === 1 ? "" : "s"} added` },
  { kind: "changed", title: (n: number) => `${n} Feature${n === 1 ? "" : "s"} changed` },
  { kind: "removed", title: (n: number) => `${n} Feature${n === 1 ? "" : "s"} removed` },
] as const;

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
  onApprove: (excluded: readonly string[], reviews: UnknownReview[]) => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  const { diff } = proposal;
  const [declined, setDeclined] = useState<ReadonlySet<string>>(new Set());
  const [reviewedSimilar, setReviewedSimilar] = useState(false);
  const [reviews, setReviews] = useState<UnknownReview[]>([]);
  const similar = (proposal.similar ?? []).filter(({ item, other }) => !declined.has(item) && (!other || !declined.has(other)));
  const keptFeatures = diff.features.filter((change) => !declined.has(change.item)).length;
  // The scope lines and the Feature domains are written with whatever is left.
  const nothing = reviews.length === 0 &&
    keptFeatures === 0 &&
    (isEmptyDiff({ ...diff, features: [], featureDomains: [] }) || diff.features.length > 0);
  const toggle = (item: string) => {
    setReviewedSimilar(false);
    setDeclined((current) => {
      const next = new Set(current);
      if (next.has(item)) next.delete(item);
      else next.add(item);
      return next;
    });
  };

  return (
    <div className="mt-4 border-t border-border pt-4" data-map-proposal>
      <h3 className="text-sm font-semibold">Review the proposal</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        This is what the proposal changes in the Feature map. Untick an item to leave it out; an approval writes
        exactly what is ticked. Nothing is written until you approve, and CodeWiki mints the ids and captures the
        evidence when it writes. This run made {snapshot.usage.calls} Agent call
        {snapshot.usage.calls === 1 ? "" : "s"} (
        {(snapshot.usage.promptTokens + snapshot.usage.outputTokens).toLocaleString("en-US")} tokens
        {snapshot.usage.measuredCalls ? "" : ", estimated"}).
      </p>

      {similar.length > 0 && (
        <section className="mt-4 space-y-2 rounded-md border border-amber-400 p-3 text-xs">
          <h4 className="font-semibold">Review similar Features</h4>
          <ul className="list-disc space-y-1 pl-4">
            {similar.map(({ message }) => <li key={message}>{message}</li>)}
          </ul>
          <p>Exclude duplicates below. Keep separate Features when they cover different work.</p>
          <label className="flex items-center gap-2">
            <input type="checkbox" disabled={deciding} checked={reviewedSimilar}
              onChange={(event) => setReviewedSimilar(event.target.checked)} />
            I reviewed the similar Features and want to keep them separate.
          </label>
        </section>
      )}
      {diff.features.length === 0 && (
        <p className="mt-4 text-xs text-muted-foreground">The proposal adds, changes and removes no Feature.</p>
      )}
      {GROUPS.map(({ kind, title }) => {
        const changes = diff.features.filter((change) => change.kind === kind);
        if (changes.length === 0) return null;
        return (
          <section key={kind} aria-label={title(changes.length)}>
            <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {title(changes.length)}
            </h4>
            <ul className="mt-2 space-y-2">
              {changes.map((change) => (
                <FeatureItem
                  key={change.item}
                  change={change}
                  kept={!declined.has(change.item)}
                  corrected={
                    change.kind === "changed"
                      ? proposal.corrections.find((entry) => entry.featureId === change.featureId)?.reason
                      : undefined
                  }
                  onToggle={() => toggle(change.item)}
                />
              ))}
            </ul>
          </section>
        );
      })}

      {diff.featureDomains.length > 0 && (
        <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Feature domains</h4>
          <ul className="mt-2 space-y-1">
            {diff.featureDomains.map((change, index) => (
              <DomainItem key={index} change={change} />
            ))}
          </ul>
          <p className="mt-1 text-[11px] text-muted-foreground">
            A Feature domain follows its Features: one that is left empty is not added.
          </p>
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

      <UnknownEditor questions={proposal.draft.unknowns} value={reviews} onChange={setReviews} disabled={deciding} />
      <details className="mt-4 text-xs">
        <summary className="cursor-pointer font-medium">Checked scope and unknowns</summary>
        {diff.appScope && <Fields fields={[diff.appScope]} />}
        <ListLines label="Checked scope" change={diff.checkedScope} />
        <ListLines label="Unknowns" change={diff.unknowns} />
        {!diff.appScope &&
          diff.checkedScope.added.length + diff.checkedScope.removed.length === 0 &&
          diff.unknowns.added.length + diff.unknowns.removed.length === 0 && (
            <p className="mt-1 text-muted-foreground">The proposal changes neither.</p>
          )}
      </details>

      {error && (
        <p role="alert" className="mt-3 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void onApprove([...declined], reviews)}
          disabled={deciding || nothing || (similar.length > 0 && !reviewedSimilar) || !reviewUnknowns(proposal.draft.unknowns, [], reviews).ok}>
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
