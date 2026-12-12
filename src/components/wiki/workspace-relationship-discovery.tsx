"use client";

import { useEffect, useId, useMemo, useRef, useState, useTransition } from "react";
import { CheckCircle2, Loader2, Radar, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentPicker } from "@/components/wiki/agent-picker";
import { plural } from "@/components/wiki/feature-map/plural";
import { Link, useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";
import type { AgentSelection } from "@/lib/agents/preferences";
import { describeFailure, type ActionFailure } from "@/lib/http/action-result";
import { isRunInFlight } from "@/lib/runs/run-model";
import {
  approveDiscovery,
  discardDiscovery,
  discoveryRunClient,
  type DiscoveryAction,
} from "@/lib/wiki/relationship-discovery/discovery-client";
// Types only: the run, its proposal and the Workspace map are read on the server.
import type { DiscoveryGap } from "@/lib/wiki/relationship-discovery/evidence";
import type { DiscoveryRow, EvidenceReview } from "@/lib/wiki/relationship-discovery/proposal";
import type { DiscoverySnapshot } from "@/lib/wiki/relationship-discovery/run";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";

type Proposal = NonNullable<DiscoverySnapshot["proposal"]>;
type ReviewSnapshot = DiscoverySnapshot & { proposal: Proposal };
/** An approval or discard the server refused: the proposal is still current. */
type Refusal = { message: string };
type Outcome =
  | { kind: "approved"; count: number }
  | { kind: "discarded" }
  /** The proposal is no longer current: decided in another tab or by a request whose answer was lost, or expired. */
  | { kind: "gone"; message: string; recovery: Recovery }
  /** No answer came back, so the decision may or may not have taken effect. */
  | { kind: "unconfirmed"; action: "approval" | "discard"; message: string; recovery: Recovery };
/**
 * Reading the run again after an outcome this client cannot vouch for. Until
 * it succeeds, neither the run nor the map on screen is known to be current.
 */
type Recovery = { status: "reading" } | { status: "failed"; error: string } | { status: "done" };
type Unsettled = Extract<Outcome, { recovery: Recovery }>;
type Deciding = "approve" | "discard" | "rerun" | "reread" | "evaluate" | null;

/** No answer reached the browser: the server may still have acted on the request. */
const unanswered = (failure: ActionFailure) => failure.status === undefined && !failure.aborted;

const NAMED_GAP =
  "mt-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50";
const CHIP = "rounded border px-1 text-[11px] font-medium";

const STEP: Record<DiscoverySnapshot["step"], string> = {
  scanning: "Scanning the members' code for requests and routes",
  preparing: "Preparing the evidence for the Agent",
  evaluating: "Waiting for the Agent's decisions",
  finished: "Review ready",
};

const DECISION: Record<DiscoveryRow["decision"], string> = {
  connection: "a Connection",
  "hand-over": "a Hand-over",
  "already-covered": "already covered",
  "no-relation": "no relationship",
  undetermined: "undetermined",
};

const ATTRIBUTION: Record<EvidenceReview["caller"]["attribution"], string> = {
  symbol: "Feature found by symbol",
  "line-range": "Feature found by line range",
  "file-only": "file only: the Feature is not established",
  unresolved: "no Feature",
};

const ROUTE_MATCH: Record<EvidenceReview["routeMatch"], string> = {
  exact: "Exact route match",
  compatible: "Compatible route match",
  ambiguous: "Ambiguous route match",
};

const OWNERSHIP: Record<EvidenceReview["ownership"], string> = {
  corroborated: "Member confirmed",
  inferred: "Member inferred",
  unresolved: "Member unresolved",
};

const GAP: Record<DiscoveryGap["kind"], string> = {
  "missing-member": "cannot be read",
  "missing-project-id": "has no Project id",
  "missing-feature-map": "has no readable Feature map",
  "incomplete-scan": "was not fully scanned",
  "duplicate-project-id": "shares its Project id with another member",
  "changed-member": "changed during the run",
  "partial-feature-map": "has a Feature map with no Features or with open unknowns",
  "incomplete-routing": "makes a request whose routing is incomplete",
  "unmatched-request": "makes a request no member's route serves",
  "unattributed-request": "has a request or route not attributed to exactly one Feature",
  "unsafe-source": "has source that cannot be read safely",
  "changed-source": "has source that changed during the run",
  "unavailable-source": "has source that could not be read",
  "source-read-limit": "has source past the read limit",
  "observation-outside-excerpt": "has a request or route outside the readable excerpt",
};

const BUDGET_STOP: Record<NonNullable<DiscoverySnapshot["diagnostics"]["budgetStop"]>, string> = {
  "request-limit": "its request limit",
  "input-limit": "its input token limit",
  "retrieval-limit": "its evidence retrieval limit",
};

/** One candidate as a person reads it: who calls whom, across which members. */
export function candidateSentence(row: Pick<DiscoveryRow, "from" | "to">): string {
  return `${row.from.featureName} in ${row.from.memberName} calls ${row.to.featureName} in ${row.to.memberName}`;
}

/**
 * Relationship discovery on a **Workspace** Feature map (COD-295). A run scans
 * the members' code for HTTP requests one member makes to another's routes,
 * optionally asks an API Agent to judge sealed pairs, and holds the result on the server
 * as a proposal. Nothing is written until a person selects candidates and
 * approves them, once, against the Workspace map revision the review was shown
 * at; each becomes an approved **Connection** with the verb `calls`.
 *
 * Kept apart from `WorkspaceReview`, which lists the unverified entries an
 * Agent already wrote to `workspace-map.json`: this proposal is not in the file.
 */
export function WorkspaceRelationshipDiscovery({ workspaceId, state }: { workspaceId: string; state: WorkspaceMapState }) {
  const ids = useId();
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const client = useMemo(() => discoveryRunClient(workspaceId), [workspaceId]);
  const process = useProcessRun<DiscoverySnapshot, DiscoveryAction>({
    client,
    label: "Relationship Discovery Run",
    // Discovery shows the Workspace's current scan or evaluation. Review actions
    // name the displayed proposal and the selection is keyed by its run id.
    followLatest: true,
    matches: (snapshot) => snapshot.workspaceId === workspaceId,
    // A proposal waits on the server until a person approves or discards it.
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.proposal !== null,
  });
  const [deciding, setDeciding] = useState<Deciding>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // Bumped on each recovery, so a proposal read back is reviewed from a fresh selection.
  const [generation, setGeneration] = useState(0);
  const snapshot = process.snapshot;
  const review = snapshot?.proposal && !isRunInFlight(snapshot.phase) ? (snapshot as ReviewSnapshot) : null;
  const unavailable = state.status === "ok" ? null : state.message;

  const start = async () => {
    setRefusal(null);
    setOutcome(null);
    await process.start({ mode: "local" });
  };

  const evaluate = async (selection: AgentSelection) => {
    if (!review || process.running || deciding !== null) return;
    setDeciding("evaluate");
    setRefusal(null);
    setOutcome(null);
    const result = await process.start({ mode: "evaluate", runId: review.id, ...selection }, review.id);
    if (!result.ok && (result.status === 404 || unanswered(result))) await process.reread();
    setDeciding(null);
  };

  /**
   * Read the run again, then the map, after an outcome this client cannot
   * vouch for. A proposal still waiting comes back for review, and one that
   * was decided does not; nothing is offered for a decision until the read
   * succeeds, and a failed read can be retried.
   */
  const recover = async (next: Unsettled) => {
    setOutcome({ ...next, recovery: { status: "reading" } });
    setDeciding("reread");
    const read = await process.reread();
    setDeciding(null);
    if (!read.ok) {
      setOutcome({ ...next, recovery: { status: "failed", error: read.error } });
      return;
    }
    setOutcome({ ...next, recovery: { status: "done" } });
    startTransition(() => router.refresh());
  };

  const reconcile = async (next: Unsettled) => {
    process.detach();
    setGeneration((current) => current + 1);
    await recover(next);
  };

  /** A refused decision leaves the proposal for review; a lost answer or a proposal that is gone is reconciled. */
  const settle = async (failure: ActionFailure, action: "approval" | "discard") => {
    const message = describeFailure(failure, action === "approval" ? "Approving the selected Connections" : "Discarding the proposal");
    const recovery = { status: "reading" } as const;
    if (unanswered(failure)) await reconcile({ kind: "unconfirmed", action, message, recovery });
    else if (failure.status === 404) await reconcile({ kind: "gone", message, recovery });
    else setRefusal({ message });
  };

  const approve = async (candidateIds: string[]): Promise<boolean> => {
    // The API refuses an empty selection; never send one.
    if (!review || candidateIds.length === 0) return false;
    setDeciding("approve");
    setRefusal(null);
    setOutcome(null);
    const result = await approveDiscovery(workspaceId, {
      runId: review.id,
      seenWorkspaceRevision: review.proposal.workspaceRevision,
      candidateIds,
    });
    setDeciding(null);
    if (!result.ok) {
      await settle(result, "approval");
      return false;
    }
    process.detach();
    setOutcome({ kind: "approved", count: result.data.connectionIds.length });
    startTransition(() => router.refresh());
    return true;
  };

  /** Release the proposal; true only when the server confirmed it. */
  const release = async (): Promise<boolean> => {
    if (!review) return false;
    setRefusal(null);
    setOutcome(null);
    const result = await discardDiscovery(workspaceId, review.id);
    if (result.ok) return true;
    setDeciding(null);
    await settle(result, "discard");
    return false;
  };

  const discard = async () => {
    if (!review) return;
    setDeciding("discard");
    if (!(await release())) return;
    setDeciding(null);
    process.detach();
    setOutcome({ kind: "discarded" });
  };

  const rerun = async () => {
    if (!review) return;
    setDeciding("rerun");
    if (!(await release())) return;
    setDeciding(null);
    process.detach();
    await start();
  };

  // An outcome not yet confirmed holds back a new run as well as a new decision.
  const unsettled = outcome !== null && "recovery" in outcome && outcome.recovery.status !== "done";
  const canStart = !process.running && !review && unavailable === null && deciding === null && !unsettled;

  return (
    // `id`: the Overview's discovery status links here (COD-303).
    <section id="relationship-discovery" aria-labelledby={`${ids}-title`} data-relationship-discovery className="mt-6 scroll-mt-4">
      <h2 id={`${ids}-title`} className="flex items-center gap-1.5 text-sm font-semibold">
        <Radar className="size-3.5" aria-hidden />
        Relationship discovery
      </h2>
      <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
        Find HTTP calls between projects locally. The scan needs no Agent or API key and makes no model requests.
        You can then ask an API Agent to evaluate the evidence. Only Connections you select and approve are written
        to the Workspace map.
      </p>

      {unavailable !== null && (
        <div role="status" data-discovery-gap className={NAMED_GAP}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            Discovery cannot run on this Workspace
          </p>
          <p className="mt-2 break-words text-sm">{unavailable}</p>
          <p className="mt-2 text-xs">Nothing was scanned or written.</p>
        </div>
      )}

      {!review && (
        <div className="mt-3 max-w-2xl space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void start()} disabled={!canStart}>
              {process.running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              {process.running ? "Discovering…" : "Discover cross-project calls"}
            </Button>
            {snapshot && isRunInFlight(snapshot.phase) && (
              <Button variant="outline" onClick={() => void process.cancel()} disabled={snapshot.phase === "cancelling"}>
                {snapshot.phase === "cancelling" ? "Cancelling…" : "Cancel"}
              </Button>
            )}
          </div>
        </div>
      )}

      {process.error && (
        <div role="alert" data-discovery-start-gap className={NAMED_GAP}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            Discovery could not continue
          </p>
          <p className="mt-2 break-words text-sm">{process.error}</p>
          <p className="mt-2 text-xs">The Workspace map was not changed.</p>
        </div>
      )}

      {snapshot && isRunInFlight(snapshot.phase) && (
        <p role="status" data-discovery-progress={snapshot.step} className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          {snapshot.phase === "cancelling" ? "Cancelling the run" : STEP[snapshot.step]}.
          {snapshot.usage.requests > 0 && ` ${plural(snapshot.usage.requests, "Agent request")} so far.`}
        </p>
      )}
      {snapshot?.phase === "cancelled" && (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          Discovery was cancelled. Nothing was written.
        </p>
      )}
      {snapshot?.phase === "error" && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {snapshot.error ?? "Discovery failed."} Nothing was written.
        </p>
      )}
      {snapshot?.phase === "complete" && !snapshot.proposal && (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          The run finished without a proposal to review. Nothing was written.
        </p>
      )}

      {outcome && !("recovery" in outcome && outcome.recovery.status === "failed") && (
        <p role="status" data-discovery-outcome={outcome.kind} className="mt-3 flex items-start gap-1.5 text-xs">
          {outcome.kind === "approved" ? (
            <>
              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
              {plural(outcome.count, "Connection")} added to the Workspace map.
            </>
          ) : outcome.kind === "discarded" ? (
            "The proposal was discarded. Nothing was written."
          ) : (
            <span>
              {outcome.kind === "gone"
                ? `${outcome.message} This proposal is no longer current: it was approved or discarded elsewhere, or it expired.`
                : `No answer came back for the ${outcome.action}, so whether it took effect is not confirmed. ${outcome.message}`}{" "}
              {outcome.recovery.status === "reading"
                ? "Reading the run again before anything else is offered."
                : refreshing
                  ? "The run was read again; refreshing the Workspace map."
                  : `The run was read again and the Workspace map refreshed${outcome.kind === "unconfirmed" ? ": check the map's Connections before deciding again" : ""}.`}
            </span>
          )}
        </p>
      )}
      {outcome && "recovery" in outcome && outcome.recovery.status === "failed" && (
        <div role="alert" data-discovery-recovery="failed" className={NAMED_GAP}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            Could not confirm the outcome
          </p>
          <p className="mt-2 break-words text-sm">
            {outcome.kind === "gone"
              ? `${outcome.message} This proposal is no longer current.`
              : `No answer came back for the ${outcome.action}, so whether it took effect is not known. ${outcome.message}`}
          </p>
          <p className="mt-2 break-words text-xs">
            Reading the run again failed: {outcome.recovery.error} Whether the Workspace map on this page is current is not
            known, and nothing is offered for a decision until the outcome is confirmed.
          </p>
          <div className="mt-3">
            <Button size="sm" onClick={() => void recover(outcome)} disabled={deciding !== null}>
              Try again
            </Button>
          </div>
        </div>
      )}

      {review && (
        <DiscoveryReview
          key={`${review.id}:${generation}`}
          snapshot={review}
          deciding={deciding}
          refusal={refusal}
          onApprove={approve}
          onEvaluate={evaluate}
          onDiscard={discard}
          onRerun={rerun}
        />
      )}
    </section>
  );
}

/**
 * The proposal under review: what the scan and the Agent found, each candidate
 * with its evidence, and one confirmed approval for the selected candidates.
 */
export function DiscoveryReview({
  snapshot,
  deciding,
  refusal,
  onApprove,
  onEvaluate,
  onDiscard,
  onRerun,
}: {
  snapshot: ReviewSnapshot;
  deciding: Deciding;
  refusal: Refusal | null;
  onApprove: (candidateIds: string[]) => Promise<boolean>;
  onEvaluate: (selection: AgentSelection) => Promise<void>;
  onDiscard: () => Promise<void>;
  onRerun: () => Promise<void>;
}) {
  const ids = useId();
  const { rows } = snapshot.proposal;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // The rows the confirmation names, frozen when it opens: that is what an approval sends.
  const [confirming, setConfirming] = useState<readonly DiscoveryRow[] | null>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  // The proposal's order, which is also the order the approval writes in.
  const chosen = rows.filter((row) => row.committable && selected.has(row.candidateId));
  const committable = rows.filter((row) => row.committable).length;
  // Nothing behind an open confirmation changes what it names.
  const locked = deciding !== null || confirming !== null;
  const open = confirming !== null;

  useEffect(() => {
    if (open) confirmRef.current?.focus();
    else if (wasConfirming.current) openRef.current?.focus();
    wasConfirming.current = open;
  }, [open]);

  const toggle = (candidateId: string, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(candidateId);
      else next.delete(candidateId);
      return next;
    });

  return (
    <div className="mt-4 rounded-lg border border-border p-4" data-discovery-review>
      <h3 className="text-sm font-semibold">Review the discovered relationships</h3>
      <DiscoverySummary snapshot={snapshot} committable={committable} />
      {snapshot.proposal.pendingCount > 0 && (
        <Evaluation
          snapshot={snapshot}
          disabled={locked}
          hasSelection={chosen.length > 0}
          onEvaluate={onEvaluate}
        />
      )}

      {rows.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">No candidate is ready for review.</p>
      ) : (
        <ul aria-label="Discovered candidates" className="mt-3 space-y-3">
          {rows.map((row) => (
            <CandidateItem
              key={row.candidateId}
              row={row}
              selected={selected.has(row.candidateId)}
              disabled={locked}
              onToggle={(on) => toggle(row.candidateId, on)}
            />
          ))}
        </ul>
      )}

      {refusal && (
        <div role="alert" data-discovery-refusal className={NAMED_GAP}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            The approval was refused
          </p>
          <p className="mt-2 break-words text-sm">{refusal.message}</p>
          <p className="mt-2 text-xs">The Workspace map was not changed. Run discovery again on the current code, or discard this proposal.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void onRerun()} disabled={locked}>
              Run discovery again
            </Button>
            <Button size="sm" variant="outline" onClick={() => void onDiscard()} disabled={locked}>
              Discard proposal
            </Button>
          </div>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          ref={openRef}
          onClick={() => setConfirming(chosen)}
          disabled={chosen.length === 0 || locked}
          aria-haspopup="dialog"
        >
          Approve selected ({chosen.length})
        </Button>
        <Button variant="outline" onClick={() => void onDiscard()} disabled={locked}>
          {deciding === "discard" ? "Discarding…" : "Discard proposal"}
        </Button>
        {deciding === "approve" && (
          <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Approving…
          </span>
        )}
        {deciding === "rerun" && (
          <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Starting a new run…
          </span>
        )}
      </div>

      {confirming && (
        <div
          role="alertdialog"
          aria-modal="false"
          aria-labelledby={`${ids}-confirm-title`}
          aria-describedby={`${ids}-confirm-detail`}
          data-discovery-confirm
          className="mt-3 rounded-md border border-border bg-card p-3"
          onKeyDown={(event) => {
            // Once submitted, the approval runs to its answer.
            if (event.key === "Escape" && deciding === null) setConfirming(null);
          }}
        >
          <p id={`${ids}-confirm-title`} className="text-sm font-medium">
            Approve {plural(confirming.length, "Connection")}?
          </p>
          <div id={`${ids}-confirm-detail`} className="mt-1 text-xs text-muted-foreground">
            <p>
              Each is written to workspace-map.json as an approved Connection, with its cited code captured, in one write
              against the revision this review was shown at. If anything it relies on changed, nothing is written.
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-4 text-foreground">
              {confirming.map((row) => (
                <li key={row.candidateId} className="break-words">
                  {candidateSentence(row)}.
                  {!row.ownershipConfirmed && (
                    <span className="text-amber-800 dark:text-amber-300">
                      {" "}Member not confirmed: approving states that this request reaches {row.to.memberName}.
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <div className="mt-3 flex gap-2">
            <Button
              ref={confirmRef}
              size="sm"
              disabled={deciding !== null || confirming.length === 0}
              onClick={async () => {
                if (confirming.length === 0) return;
                const approved = await onApprove(confirming.map((row) => row.candidateId));
                if (approved) return;
                setConfirming(null);
              }}
            >
              Approve {plural(confirming.length, "Connection")}
            </Button>
            <Button size="sm" variant="outline" disabled={deciding !== null} onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Choose an API only after scanning. Edits here belong to this review and
 * leave the saved Planning and Ask profiles alone. */
function Evaluation({ snapshot, disabled, hasSelection, onEvaluate }: {
  snapshot: ReviewSnapshot;
  disabled: boolean;
  hasSelection: boolean;
  onEvaluate: (selection: AgentSelection) => Promise<void>;
}) {
  const { agents, selection: saved } = useAgents({ profile: "planning" });
  const [picked, setPicked] = useState<AgentSelection | null>(null);
  const available = agents?.filter(agent => agent.available && agent.transport === "api");
  const preferred = picked ?? saved;
  const selection = available?.some(agent => agent.id === preferred.agentId) ? preferred :
    { agentId: available?.[0]?.id ?? "", model: "", effort: "" };
  const retry = snapshot.diagnostics.mode === "native";
  const count = snapshot.proposal.pendingCount;
  return (
    <fieldset disabled={disabled} className="mt-4 min-w-0 space-y-2 rounded-lg border border-border p-3 text-xs">
      <legend className="px-1 font-semibold">Optional API evaluation</legend>
      <p className="leading-5 text-muted-foreground">
        Only pending candidates and their captured evidence, including code excerpts, go to the selected provider.
        Each click allows up to four model requests. Charges may apply. You still review and approve each Connection.
      </p>
      {!available ? <p>Checking for API Agents…</p> : !available.length ? (
        <p>
          No API Agent is available. You can review the evidence below without a key.{" "}
          <Link href="/wiki/models" className="font-medium underline underline-offset-2">Open Model setup</Link>
        </p>
      ) : (
        <>
          <AgentPicker
            agents={available}
            agentId={selection.agentId}
            model={selection.model}
            effort={selection.effort}
            onSelect={agentId => {
              if (agentId !== selection.agentId) setPicked({ agentId, model: "", effort: "" });
            }}
            onSelectModel={model => setPicked({ ...selection, model, effort: "" })}
            onSelectEffort={effort => setPicked({ ...selection, effort })}
          />
          <Button size="sm" disabled={hasSelection} onClick={() => void onEvaluate(selection)}>
            {retry ? `Retry ${plural(count, "pending candidate")}` : `Evaluate ${plural(count, "candidate")}`}
          </Button>
          {hasSelection && <p>Clear the selection before retrying. Approving it closes this proposal.</p>}
        </>
      )}
    </fieldset>
  );
}

/** What the scan and the Agent covered, and what they left out, so a short list is never read as complete. */
function DiscoverySummary({ snapshot, committable }: { snapshot: ReviewSnapshot; committable: number }) {
  const { diagnostics: d, usage, proposal } = snapshot;
  // A truncated scan undercounts everything read off it.
  const count = (n: number, noun: string) => (d.lowerBound ? `at least ${plural(n, noun)}` : plural(n, noun));
  const deferred = d.deferredByTokens + d.deferredByRows + d.deferredByCalls;
  const lines: string[] = [
    `The scan found ${count(d.discovered, "candidate")}. ${plural(proposal.rows.length, "candidate")} ${proposal.rows.length === 1 ? "is" : "are"} listed below, ${committable} of them can be approved.`,
  ];
  if (d.duplicateApproved + d.duplicateUnverified > 0) {
    lines.push(
      `Skipped because the Workspace map already holds them: ${count(d.duplicateApproved, "approved Connection")} and ${count(d.duplicateUnverified, "unverified Connection")}.`,
    );
  }
  if (d.mode === "native") lines.push(
    `The Agent evaluated ${plural(d.evaluated, "candidate")} and returned a valid decision for ${d.validated}. ${plural(d.unjudged, "listed candidate")} ${d.unjudged === 1 ? "has" : "have"} none.`,
  );
  if (deferred + d.remainingUnattempted > 0) {
    lines.push(
      `Deferred: ${d.deferredByTokens} for the token budget, ${d.deferredByRows} for the row limit, ${d.deferredByCalls} for the request limit; ${d.remainingUnattempted} not attempted.`,
    );
  }
  if (d.samplesOmitted > 0) lines.push(`Omitted: ${plural(d.samplesOmitted, "evidence sample")} not shown.`);
  // These pairs were compared and matched; the scan keeps only so many of them.
  if (d.pairsDeferred > 0) {
    lines.push(`Matched and omitted: ${count(d.pairsDeferred, "request and route pair")} past what the scan keeps.`);
  }
  // Work that stopped early is the route matching's own count.
  const truncated = [
    d.incompleteRouteRequests > 0 && plural(d.incompleteRouteRequests, "request"),
    d.incompleteRouteShapes > 0 && plural(d.incompleteRouteShapes, "route shape"),
  ].filter(Boolean);
  if (truncated.length) lines.push(`Truncated: route matching stopped early for ${truncated.join(" and ")}.`);
  const requests = [
    d.unresolvedRequests > 0 && `${count(d.unresolvedRequests, "request")} with incomplete routing`,
    d.unmatchedRequests > 0 && `${count(d.unmatchedRequests, "request")} no member's route serves`,
    d.unresolvedOwnership > 0 && `${count(d.unresolvedOwnership, "request")} whose receiving member is unresolved`,
  ].filter(Boolean);
  if (requests.length) lines.push(`Requests: ${requests.join("; ")}.`);
  if (d.budgetStop) lines.push(`The Agent stopped at ${BUDGET_STOP[d.budgetStop]}.`);
  if (d.mode === "local") lines.push("Local scan complete. 0 model requests. No Connections written.");
  else if (d.mode === "native") lines.push(
    `${plural(usage.requests, "model request")} across all attempts. Latest Agent ${snapshot.agent.id}${snapshot.agent.model ? ` (${snapshot.agent.model})` : ""}.`,
    `Estimated input for all requests was ${usage.estimatedInputTokens} tokens. Providers reported ${usage.providerInputTokens} input and ${usage.providerOutputTokens} output tokens.`,
  );

  return (
    <div className="mt-2 space-y-2 text-xs leading-5">
      {d.lowerBound && (
        <p data-discovery-lower-bound className="font-medium text-amber-800 dark:text-amber-300">
          The scan was incomplete, so every total read off it is a lower bound.
        </p>
      )}
      {d.mode === "pack-only" && (
        <p className="font-medium text-amber-800 dark:text-amber-300">
          This Agent could not be limited to the evidence here. No model requests were made. Choose an API Agent
          to evaluate pending candidates.
        </p>
      )}
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {d.gaps.length > 0 && (
        <div>
          <p className="font-medium">Gaps</p>
          <ul aria-label="Discovery gaps" className="mt-1 list-disc space-y-0.5 pl-4" data-discovery-gaps>
            {d.gaps.map((gap, index) => (
              <li key={index} data-discovery-gap-kind={gap.kind} className="break-words">
                {gap.member ?? "A member"} {GAP[gap.kind]}
                {gap.path && (
                  <span className="font-mono text-muted-foreground">
                    {" "}
                    ({gap.path}
                    {gap.line ? `:${gap.line}` : ""})
                  </span>
                )}
                .
              </li>
            ))}
          </ul>
          {d.gapsOmitted > 0 && <p className="mt-1 text-muted-foreground">{plural(d.gapsOmitted, "more gap")} not listed.</p>}
        </div>
      )}
    </div>
  );
}

function CandidateItem({
  row,
  selected,
  disabled,
  onToggle,
}: {
  row: DiscoveryRow;
  selected: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const ids = useId();
  const sentence = candidateSentence(row);
  const cited = new Set(row.evidenceIds);
  return (
    <li
      data-discovery-row={row.candidateId}
      data-committable={row.committable}
      className={`rounded-lg border p-3 ${row.committable ? "border-border" : "border-dashed border-border bg-muted/30"}`}
    >
      <div className="flex items-start gap-3">
        {row.committable && (
          <input
            id={`${ids}-select`}
            type="checkbox"
            className="mt-1"
            checked={selected}
            disabled={disabled}
            aria-describedby={`${ids}-note`}
            onChange={(event) => onToggle(event.target.checked)}
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium">
            {row.committable ? (
              <label htmlFor={`${ids}-select`}>{sentence}</label>
            ) : (
              sentence
            )}
          </p>
          <p className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
            {row.from.memberName} &rarr; {row.verb} &rarr; {row.to.memberName} &middot; candidate {row.candidateId}
          </p>

          <div id={`${ids}-note`} className="mt-2">
            {row.committable && !row.ownershipConfirmed && (
              <p data-member-unconfirmed className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50">
                <strong className="font-semibold">Member not confirmed.</strong> No evidence confirms which member serves
                this request; approving states that it reaches {row.to.memberName}.
              </p>
            )}
            {!row.committable && (
              <p data-disabled-reason className="text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">Cannot be approved:</span> {row.reason ?? "This candidate is not committable."}
              </p>
            )}
          </div>

          {row.justification && (
            <p className="mt-2 text-xs">
              <span className="text-muted-foreground">The Agent&rsquo;s decision: </span>
              <span className="font-medium">{DECISION[row.decision]}</span>
            </p>
          )}
          {row.justification && (
            <p className="mt-1 whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-xs text-muted-foreground" data-justification>
              {row.justification}
            </p>
          )}

          {row.evidence.length > 0 ? (
            <ul aria-label={`Evidence for ${sentence}`} className="mt-2 space-y-2">
              {row.evidence.map((pair) => (
                <EvidencePair key={pair.id} pair={pair} cited={cited.has(pair.id)} />
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-muted-foreground">No complete request and route pair could be shown.</p>
          )}
          {row.omittedSamples > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">{plural(row.omittedSamples, "more request")} not shown.</p>
          )}
        </div>
      </div>
    </li>
  );
}

function EvidencePair({ pair, cited }: { pair: EvidenceReview; cited: boolean }) {
  const uncertain = [
    pair.routeMatch !== "exact" && ROUTE_MATCH[pair.routeMatch],
    !pair.preferred && "not the preferred route",
    !pair.routingComplete && "routing incomplete",
    pair.alternativeRoutes > 0 && `${plural(pair.alternativeRoutes, "other route")} also match`,
  ].filter(Boolean);
  return (
    <li data-evidence={pair.id} className="rounded-md bg-muted/40 p-2 text-xs">
      <p className="flex flex-wrap items-center gap-1.5">
        <span className="break-all font-mono">
          {pair.method ?? "ANY"} {pair.requestPath} &rarr; {pair.routePath}
        </span>
        {cited && <span className={`${CHIP} border-sky-600/50 text-sky-800 dark:border-sky-400/50 dark:text-sky-300`}>cited</span>}
        <span
          className={`${CHIP} ${
            pair.ownership === "corroborated"
              ? "border-emerald-600/50 text-emerald-800 dark:border-emerald-400/50 dark:text-emerald-300"
              : "border-amber-600/50 text-amber-800 dark:border-amber-400/50 dark:text-amber-300"
          }`}
        >
          {OWNERSHIP[pair.ownership]}
        </span>
      </p>
      <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        <dt className="text-muted-foreground">Request</dt>
        <dd className="break-words">
          <Site site={pair.caller} />
        </dd>
        <dt className="text-muted-foreground">Route</dt>
        <dd className="break-words">
          <Site site={pair.route} />
        </dd>
        <dt className="text-muted-foreground">Match</dt>
        <dd>{uncertain.length > 0 ? uncertain.join(", ") : ROUTE_MATCH.exact}</dd>
        <dt className="text-muted-foreground">Member</dt>
        <dd>{pair.ownershipReason}</dd>
      </dl>
      {pair.previews && (
        <div className="mt-1 grid gap-1 sm:grid-cols-2">
          <Snippet label="Request code" code={pair.previews.caller} clipped={pair.previews.callerTruncated} />
          <Snippet label="Route code" code={pair.previews.route} clipped={pair.previews.routeTruncated} />
        </div>
      )}
    </li>
  );
}

function Site({ site }: { site: EvidenceReview["caller"] }) {
  return (
    <>
      <span className="font-mono">
        {site.path}:{site.line}
        {site.symbol ? ` ${site.symbol}` : ""}
      </span>
      <span className={site.attribution === "symbol" || site.attribution === "line-range" ? "text-muted-foreground" : "text-amber-800 dark:text-amber-300"}>
        {" "}
        ({ATTRIBUTION[site.attribution]})
      </span>
    </>
  );
}

/** Source text from a member, shown as text and never interpreted. */
function Snippet({ label, code, clipped }: { label: string; code: string; clipped: boolean }) {
  return (
    <figure className="min-w-0">
      <figcaption className="text-muted-foreground">
        {label}
        {clipped && " (clipped)"}
      </figcaption>
      <pre className="mt-0.5 whitespace-pre-wrap break-words rounded border border-border bg-background p-1.5 font-mono text-[11px]">
        {code}
      </pre>
    </figure>
  );
}
