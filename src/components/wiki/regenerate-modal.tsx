"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { GEN_PHASE_LABELS, type GenProgress } from "@/lib/wiki/generate/gen-events";
import {
  runPageRefresh,
  runPageRevalidation,
} from "@/lib/wiki/page/page-refresh-client";
import { useAgents, type Agent } from "./use-agents";
import { useGeneration } from "./use-generation";
import { GenerationProgress } from "./generation-progress";
import { AgentModelField } from "./agent-model-control";
import { ModalShell } from "./modal-shell";
import { pageFileLabel } from "@/lib/wiki/page/page-location";
import type { RepairAction } from "@/lib/wiki/freshness/freshness-verdict";
import { sameCommit } from "@/lib/wiki/freshness/freshness-summary";
import type { CheckoutRemedyNotice } from "@/lib/wiki/citations/placement-summary";
import {
  confirmationFor,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/publish/checkout-refusal";
import { refreshFailureMessage, revalidationFailureMessage } from "./refresh-failure";
import { MissingEvidenceStep } from "./missing-evidence-step";
import { confirmMissingEvidenceLabel } from "./vocab";

/** The action this dialog puts first. */
type PrimaryAction = Extract<RepairAction, "refresh" | "regenerate" | "revalidate">;

const TITLE_VERB: Record<PrimaryAction, string> = {
  refresh: "Refresh",
  regenerate: "Regenerate",
  revalidate: "Revalidate",
};

const PRIMARY_BUTTON =
  "flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50";
const SECONDARY_BUTTON =
  "flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";

/**
 * The action the Freshness verdict recommends, when this dialog can run it
 * (ADR-0041): Refresh only with a Stale Reference to send it, since a Refresh
 * Agent works only from those. Otherwise none. Never a default: with nothing
 * recommended, because nothing needs doing or because a Checkout remedy
 * withholds every write (ADR-0059), putting Revalidation first would press a
 * stamp the verdict did not ask for, from a checkout that may be older than
 * the Page's evidence. Investigate is the banner's, not this dialog's.
 */
function primaryActionFor(
  recommended: RepairAction | null,
  hasStaleRefs: boolean,
): PrimaryAction | null {
  switch (recommended) {
    case "regenerate":
    case "revalidate":
      return recommended;
    case "refresh":
      return hasStaleRefs ? "refresh" : null;
    default:
      return null;
  }
}

type Props = {
  open: boolean;
  onClose: () => void;
  slug: string;
  title: string;
  /**
   * The Page's Freshness anchor (`freshnessAnchor`): its Revalidation stamp
   * when it has one, else `generated_at_sha`. Comparing HEAD against the
   * generation stamp alone would call a just-revalidated Page out of date.
   */
  anchorSha: string;
  /** True when `anchorSha` is a Revalidation stamp, so it reads "verified at". */
  revalidated: boolean;
  headSha: string | null;
  wikiLocationBase: string;
  /**
   * The Page's Freshness verdict recommendation; null when it recommends
   * nothing or no verdict could be computed. The recommended action, when the
   * dialog can run it, is its primary action; with none, no action leads.
   */
  recommended: RepairAction | null;
  /**
   * Every other action the verdict permits. The dialog offers only these and
   * the recommendation, so a Broken Page is not offered the Refresh its
   * verdict withholds. A caller with no verdict passes every action, so an
   * unknown never hides one.
   */
  alternates: readonly RepairAction[];
  /**
   * The verdict's Checkout remedy with its one wording (ADR-0059); null when
   * none. While set, this checkout cannot judge the Page: the dialog names the
   * remedy and offers no action that would stamp the Page, except, under
   * fetch-then-confirm, the {@link humanOnly} ones.
   */
  remedy: CheckoutRemedyNotice | null;
  /**
   * The verdict's human-only actions (ADR-0059): under fetch-then-confirm, the
   * stamping actions a human may still take once a fetch in the main checkout
   * (or through the common dir where there is none) leaves the evidence
   * missing and they confirm it. This dialog is a human's, so it offers them
   * live, and each one's `evidence-missing` refusal becomes the confirm step.
   * Empty on every other branch.
   */
  humanOnly: readonly RepairAction[];
  /** The trunk the Page's evidence is judged against, which a confirmation names; null without one. */
  trunk: string | null;
  /**
   * The clone's one `code.root` configuration error (ADR-0059:27), or the
   * verdict's reason for it; null in the code repository this wiki documents.
   * While set, nothing here is about the Page's own code, and every stamp
   * from this clone is refused: the dialog shows the error in place of its
   * freshness paragraph and offers nothing.
   */
  configurationError: string | null;
  /**
   * Whether any Reference is Stale. A Refresh Agent is shown only those
   * citations, so without one it would be paid to read no evidence and could
   * only answer "unchanged"; the dialog then does not offer it. Callers that
   * cannot tell pass true, so an unknown never hides an action.
   */
  hasStaleRefs: boolean;
};

type LocalAction = "refresh" | "revalidate";

type LocalState =
  | { phase: "idle" }
  | { phase: "running"; action: LocalAction }
  | { phase: "done"; message: string }
  /**
   * The refresh Agent proposed no change. `confirmation` is the one a human
   * gave the refresh, if any: the Revalidation that confirms the proposal
   * stamps against the same evidence, so it re-sends it rather than asking
   * for a second fetch.
   */
  | { phase: "review"; summary: string; confirmation: MissingEvidenceConfirmation | null }
  /** An `evidence-missing` refusal a human answers with a confirmation (ADR-0059). */
  | { phase: "confirm"; action: LocalAction; refusal: CheckoutRemedyRefusal }
  /**
   * The action wrote nothing. `retryable` is false for a Checkout refusal,
   * which every other action here would meet too until the checkout moves.
   */
  | { phase: "error"; message: string; needsFullRepair: boolean; retryable: boolean };

/** A refusal's own fields, without the result status and slug around them. */
function refusalOf(result: CheckoutRemedyRefusal): CheckoutRemedyRefusal {
  const { code, remedy, values, readAt, message } = result;
  return { code, remedy, values, readAt, message };
}

/**
 * Per-Page freshness modal (ADR-0039). Localized Page refresh is the default
 * for a Page with Stale References, explicit Revalidation is the
 * zero-generation path, and complete rebuilding runs through the legacy
 * generation pipeline: an escape hatch, unless the Freshness verdict
 * recommends it (ADR-0041), in which case it is the primary action.
 *
 * Every action it offers is one the verdict permits. Under a Checkout remedy
 * it permits none (ADR-0059): each would stamp evidence read from a checkout
 * older than the Page's, so the dialog shows the remedy instead, and the
 * reader's own pull or fetch brings the actions back. Fetch-then-confirm is
 * the exception: its human-only actions stay live, since a person is the one
 * who may confirm missing evidence. Each is refused first with the values
 * missing and a read time, and the dialog then asks for the confirmation,
 * which re-sends exactly those, through the action that was refused.
 */
export function RegenerateModal({
  open,
  onClose,
  slug,
  title,
  anchorSha,
  revalidated,
  headSha,
  wikiLocationBase,
  recommended,
  alternates,
  remedy,
  humanOnly,
  trunk,
  configurationError,
  hasStaleRefs,
}: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const {
    agents,
    agentId,
    setAgentId,
    model,
    setModel,
    effort,
    setEffort,
  } = useAgents({ profile: "maintenance", enabled: open });
  const {
    progress,
    running: generationRunning,
    run: runGeneration,
    cancel: cancelGeneration,
    reset: resetGeneration,
  } = useGeneration({
    // Reattach only to a run regenerating *this* Page (COD-195). A run started
    // from another Page's modal is in flight for the same project, but showing
    // its log here would attribute someone else's agent output to this Page.
    attach: (snapshot) =>
      snapshot.target.overwriteSlug === slug &&
      (snapshot.phase === "running" || snapshot.phase === "cancelling"),
  });
  const [local, setLocal] = useState<LocalState>({ phase: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  const localRunning = local.phase === "running";
  const running = localRunning || generationRunning;

  const resetAll = () => {
    setLocal({ phase: "idle" });
    resetGeneration();
  };

  const closeAndReset = () => {
    if (running) return;
    resetAll();
    onClose();
  };

  // Closing aborts only this dialog's own request-bound work. It never cancels
  // a generation run: the store owns that run so it survives the dialog closing
  // and the reader navigating away (COD-195), and "Cancel rebuild" is the one
  // control that stops it. Cancelling whenever the dialog sat closed ran on
  // every reader mount, aborting whatever run the project had in flight and
  // leaving this dialog opening onto that "lost" run instead of its actions.
  useEffect(() => {
    if (!open) abortRef.current?.abort();
  }, [open]);

  const refresh = async (confirmation?: MissingEvidenceConfirmation) => {
    if (running || !agentId) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setLocal({ phase: "running", action: "refresh" });
    const result = await runPageRefresh(
      {
        slug,
        agentId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(confirmation ? { confirmation } : {}),
      },
      abort.signal,
    );
    abortRef.current = null;
    if (result.status === "updated") {
      setLocal({
        phase: "done",
        message: `Refreshed ${result.editsApplied} localized edit${result.editsApplied === 1 ? "" : "s"} in ${result.attempts} attempt${result.attempts === 1 ? "" : "s"}.`,
      });
    } else if (result.status === "revalidation-required") {
      setLocal({
        phase: "review",
        summary:
          result.summary ||
          "The refresh Agent believes the existing Page remains accurate.",
        confirmation: confirmation ?? null,
      });
    } else if (result.status === "needs-checkout-remedy" && confirmationFor(result)) {
      setLocal({ phase: "confirm", action: "refresh", refusal: refusalOf(result) });
    } else {
      setLocal({
        phase: "error",
        message: refreshFailureMessage(result),
        needsFullRepair: result.status === "needs-full-repair",
        retryable: result.status !== "needs-checkout-remedy",
      });
    }
  };

  const revalidate = async (confirmation?: MissingEvidenceConfirmation) => {
    if (running) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setLocal({ phase: "running", action: "revalidate" });
    const result = confirmation
      ? await runPageRevalidation(slug, abort.signal, confirmation)
      : await runPageRevalidation(slug, abort.signal);
    abortRef.current = null;
    if (result.status === "revalidated") {
      setLocal({
        phase: "done",
        message: `Revalidated at ${result.verifiedAtSha}${result.sourceClean ? " from a committed-clean source snapshot" : " using current source hashes"}.`,
      });
    } else if (result.status === "needs-checkout-remedy" && confirmationFor(result)) {
      setLocal({ phase: "confirm", action: "revalidate", refusal: refusalOf(result) });
    } else {
      setLocal({
        phase: "error",
        message: revalidationFailureMessage(result),
        needsFullRepair: false,
        retryable: result.status !== "needs-checkout-remedy",
      });
    }
  };

  const rebuild = (confirmation?: MissingEvidenceConfirmation) => {
    if (running || !agentId) return;
    setLocal({ phase: "idle" });
    void runGeneration({
      agentId,
      profile: "maintenance",
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      overwriteSlug: slug,
      ...(confirmation ? { confirmation } : {}),
    });
  };

  const finishAndRefresh = () => {
    resetAll();
    onClose();
    startTransition(() => router.refresh());
  };

  if (!open) return null;

  const availableAgents = agents?.filter((agent) => agent.available) ?? [];
  const generationActive = progress.phase !== "idle";
  const generationProgress =
    generationActive &&
    progress.phase !== "done" &&
    progress.phase !== "error";
  const generationDone = progress.phase === "done";
  const generationError = progress.phase === "error";
  const showingConfirm = local.phase === "idle" && !generationActive;
  // One commit however each side abbreviates it: HEAD arrives at the basis
  // label's length, an anchor at whatever length it was stamped.
  const shaChanged = !!headSha && !sameCommit(headSha, anchorSha);
  // Under fetch-then-confirm a human may still act (ADR-0059): the verdict
  // lists those actions as humanOnly, and this dialog is a human's.
  const humanActions = remedy?.kind === "fetch-then-confirm" && humanOnly.length > 0;
  // Nothing may run: a clone of another repository, or a remedy only a
  // checkout move resolves.
  const withheld = configurationError !== null || (remedy !== null && !humanActions);
  const primary =
    remedy || configurationError ? null : primaryActionFor(recommended, hasStaleRefs);
  // What the verdict permits: its recommendation and its alternates; under
  // fetch-then-confirm the human-only actions; and nothing at all under any
  // other remedy, whose alternates are empty, or in a mis-pointed clone.
  const permits = (action: RepairAction) =>
    configurationError !== null
      ? false
      : remedy
        ? humanActions && humanOnly.includes(action)
        : recommended === action || alternates.includes(action);
  // Offered only with changed evidence to send: with no Stale Reference the
  // Agent would be paid to answer "unchanged". And only where the verdict
  // permits it, so a Broken Page, whose verdict has always withheld Refresh
  // (nothing left to anchor on), is no longer offered one here either
  // (ADR-0041, amended 2026-09-24).
  const refreshOffered = hasStaleRefs && permits("refresh");
  const canRunAgent = !!agentId && availableAgents.length > 0;

  // The refusal a human answers next, whichever action met it: a local one's
  // from its result, a rebuild's from the generation run's progress. A second
  // refusal replaces the first, read time and all.
  const rebuildRefusal =
    generationError && progress.refusal && confirmationFor(progress.refusal)
      ? progress.refusal
      : null;
  const pending: { action: LocalAction | "regenerate"; refusal: CheckoutRemedyRefusal } | null =
    local.phase === "confirm"
      ? { action: local.action, refusal: local.refusal }
      : rebuildRefusal
        ? { action: "regenerate", refusal: rebuildRefusal }
        : null;
  const confirmNeedsAgent = pending !== null && pending.action !== "revalidate";

  const confirm = () => {
    const confirmation = pending ? confirmationFor(pending.refusal) : null;
    if (!pending || !confirmation) return;
    switch (pending.action) {
      case "refresh":
        void refresh(confirmation);
        return;
      case "revalidate":
        void revalidate(confirmation);
        return;
      case "regenerate":
        rebuild(confirmation);
        return;
    }
  };

  const footerStatus = footerStatusFor({
    showingConfirm,
    withheld: withheld ? (configurationError !== null ? "configuration" : "remedy") : null,
    humanActions,
    pending: pending !== null,
    canRunAgent: availableAgents.length > 0,
    refreshOffered,
    local,
    progress,
  });

  return (
    <ModalShell
      icon={<RefreshCw className="size-4 text-primary" />}
      title={
        <>
          <h2 className="truncate text-sm font-semibold">
            {primary ? TITLE_VERB[primary] : "Freshness of"} &ldquo;{title}&rdquo;
          </h2>
          <p className="font-mono text-[10px] text-muted-foreground">
            {pageFileLabel(slug, wikiLocationBase)}
          </p>
        </>
      }
      onClose={closeAndReset}
      closeDisabled={running}
      footerStatus={footerStatus}
      footerActions={
        <>
          {showingConfirm && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                {withheld ? "Close" : "Cancel"}
              </button>
              {permits("revalidate") && (
                <button
                  onClick={() => void revalidate()}
                  className={primary === "revalidate" ? PRIMARY_BUTTON : SECONDARY_BUTTON}
                >
                  <FileCheck2 className="size-3" />
                  Content is still accurate
                </button>
              )}
              {refreshOffered && (
                <button
                  onClick={() => void refresh()}
                  disabled={!canRunAgent}
                  className={primary === "refresh" ? PRIMARY_BUTTON : SECONDARY_BUTTON}
                >
                  <RefreshCw className="size-3" />
                  Refresh affected content
                </button>
              )}
              {primary === "regenerate" && (
                <button
                  onClick={() => rebuild()}
                  disabled={!canRunAgent}
                  className={PRIMARY_BUTTON}
                >
                  <RotateCcw className="size-3" />
                  Rebuild full Page
                </button>
              )}
            </>
          )}

          {pending && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
              <button
                onClick={confirm}
                disabled={confirmNeedsAgent && !canRunAgent}
                className={PRIMARY_BUTTON}
              >
                <ShieldCheck className="size-3" />
                {confirmMissingEvidenceLabel(trunk, pending.refusal.values.length)}
              </button>
            </>
          )}

          {local.phase === "running" && (
            <button
              onClick={() => abortRef.current?.abort()}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Cancel
            </button>
          )}

          {local.phase === "review" && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Keep Stale
              </button>
              <button
                onClick={() => void revalidate(local.confirmation ?? undefined)}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <FileCheck2 className="size-3" />
                Confirm and Revalidate
              </button>
            </>
          )}

          {local.phase === "done" && (
            <button
              onClick={finishAndRefresh}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              Done — show Page
            </button>
          )}

          {local.phase === "error" && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
              {local.needsFullRepair && !withheld ? (
                <button
                  onClick={() => rebuild()}
                  disabled={!agentId || availableAgents.length === 0}
                  className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  <RotateCcw className="size-3" />
                  Rebuild full Page
                </button>
              ) : local.retryable ? (
                <button
                  onClick={() => setLocal({ phase: "idle" })}
                  className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted"
                >
                  Try another action
                </button>
              ) : null}
            </>
          )}

          {generationProgress && (
            <button
              onClick={() => {
                cancelGeneration();
                resetAll();
                onClose();
              }}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Cancel rebuild
            </button>
          )}

          {generationDone && (
            <button
              onClick={finishAndRefresh}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              Done — show rebuilt Page
            </button>
          )}

          {generationError && !pending && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
              {/* A Checkout refusal meets every retry until the checkout
                  moves, so none is offered beside its instruction. */}
              {!withheld && !progress.refusal && (
                <button
                  onClick={() => rebuild()}
                  className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <RotateCcw className="size-3" />
                  Try rebuild again
                </button>
              )}
            </>
          )}
        </>
      }
    >
      {showingConfirm && (
        <ConfirmView
          slug={slug}
          anchorSha={anchorSha}
          revalidated={revalidated}
          headSha={headSha}
          shaChanged={shaChanged}
          refreshOffered={refreshOffered}
          // Only a Broken Page's verdict recommends investigating.
          brokenCitation={recommended === "investigate"}
          remedy={remedy}
          humanActions={humanActions}
          configurationError={configurationError}
          agentPicker={!withheld}
          rebuildOffered={permits("regenerate")}
          rebuildIsPrimary={primary === "regenerate"}
          agents={agents}
          agentId={agentId}
          setAgentId={setAgentId}
          model={model}
          setModel={setModel}
          effort={effort}
          setEffort={setEffort}
          onRebuild={() => rebuild()}
          canRunAgent={canRunAgent}
          wikiLocationBase={wikiLocationBase}
        />
      )}

      {pending && (
        <div className="p-5">
          <MissingEvidenceStep refusal={pending.refusal} trunk={trunk} />
        </div>
      )}

      {local.phase === "running" && (
        <div className="flex min-h-48 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {local.action === "refresh"
            ? "Assessing stale evidence and preparing localized edits…"
            : "Resolving References and recapturing hashes…"}
        </div>
      )}

      {local.phase === "review" && (
        <div className="space-y-3 p-5">
          <div className="flex items-start gap-2 rounded-md border border-blue-300 bg-blue-50 px-3 py-3 text-sm text-blue-950 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-100">
            <FileCheck2 className="mt-0.5 size-4 shrink-0" />
            <div>
              <p className="font-medium">The Agent proposed no prose change.</p>
              <p className="mt-1 text-xs opacity-90">{local.summary}</p>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            The spawned Agent cannot clear the warning itself. Confirm only if
            you can attest that the current Page still explains the changed
            code accurately.
          </p>
        </div>
      )}

      {local.phase === "done" && (
        <div className="flex min-h-48 items-center justify-center gap-2 p-6 text-sm">
          <CheckCircle2 className="size-5 text-emerald-600" />
          {local.message}
        </div>
      )}

      {local.phase === "error" && (
        <div className="space-y-3 p-5">
          <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-3 text-sm text-red-950 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>{local.message}</span>
          </div>
          {local.needsFullRepair && (
            <p className="text-xs text-muted-foreground">
              A localized refresh could not safely proceed. The existing Page
              is untouched; a complete rebuild is available only through the
              explicit action below.
            </p>
          )}
        </div>
      )}

      {generationActive && !pending && <GenerationProgress progress={progress} />}
    </ModalShell>
  );
}

/**
 * The one line under the modal, resolved from the two things that can be
 * happening: a local freshness action ({@link LocalState}) or a full rebuild
 * running through the generation pipeline.
 *
 * A lookup keyed by phase rather than a ternary chain: the chain read as a
 * priority order it did not actually have — the two machines are disjoint (a
 * local phase past `idle` means no rebuild is in flight, and vice versa) — and
 * every added phase deepened the nesting instead of adding a row.
 */
function footerStatusFor({
  showingConfirm,
  withheld,
  humanActions,
  pending,
  canRunAgent,
  refreshOffered,
  local,
  progress,
}: {
  showingConfirm: boolean;
  /**
   * Why nothing may run, when nothing may: a Checkout remedy only a checkout
   * move resolves, or a clone of another repository. The panel above names it.
   */
  withheld: "remedy" | "configuration" | null;
  /** Fetch-then-confirm's human-only actions are on offer. */
  humanActions: boolean;
  /** A refusal waits on a human's Missing-evidence confirmation. */
  pending: boolean;
  canRunAgent: boolean;
  /** Whether the dialog offers a localized refresh at all. */
  refreshOffered: boolean;
  local: LocalState;
  progress: GenProgress;
}): string | null {
  if (pending) return "Nothing was written. The write waits on your confirmation.";
  if (showingConfirm) {
    if (withheld === "configuration") {
      return "No freshness action is offered from a clone of another code repository.";
    }
    if (withheld === "remedy") {
      return "No freshness action is offered until this checkout can judge the Page.";
    }
    if (humanActions) {
      return "Each action asks you to confirm the missing evidence first.";
    }
    if (canRunAgent) return "Choose the cheapest truthful freshness action.";
    return refreshOffered
      ? "Revalidation is available; localized refresh needs a coding Agent."
      : "Revalidation is available; a rebuild needs a coding Agent.";
  }

  const localStatus: Record<LocalState["phase"], (s: LocalState) => string | null> = {
    idle: () => null,
    running: (s) =>
      s.phase === "running" && s.action === "refresh"
        ? "Agent is assessing only the affected content…"
        : "Recapturing current evidence without generation…",
    done: (s) => (s.phase === "done" ? s.message : null),
    review: () => "Agent proposed unchanged; your explicit confirmation is required.",
    // Answered above: a confirm phase is always pending.
    confirm: () => "Nothing was written. The write waits on your confirmation.",
    error: () => "Freshness action did not write the Page.",
  };
  if (local.phase !== "idle") return localStatus[local.phase](local);

  // Only a rebuild is left: `showingConfirm` already excluded an idle pipeline.
  if (progress.phase === "done") {
    return `Rebuilt in ${progress.attempts} attempt${progress.attempts === 1 ? "" : "s"}.`;
  }
  if (progress.phase === "error") return "Full Page rebuild failed.";
  if (progress.phase === "idle") return null;
  return GEN_PHASE_LABELS[progress.phase];
}

/**
 * Under a remedy, why this checkout cannot judge the Page, before the remedy's
 * own instruction. Pull means some evidence value is placed newer than HEAD,
 * whether the Page anchor or a Location commit, so it is worded against the
 * Page's evidence rather than against the anchor printed above. Missing
 * evidence may be only newer than the clone's last fetch, or may never have
 * been on the trunk; the instruction after it says how a human tells which.
 */
const REMEDY_CAUSE: Record<CheckoutRemedyNotice["kind"], string> = {
  pull: "HEAD is older than this Page's evidence, so this checkout cannot judge the Page.",
  "fetch-full-history":
    "This shallow clone's history does not reach this Page's evidence, so this checkout " +
    "cannot judge the Page.",
  "fetch-then-confirm":
    "This clone of the code repository lacks some of this Page's evidence, which may only " +
    "be newer than its last fetch, so this checkout cannot judge the Page on its own.",
};

/**
 * Under fetch-then-confirm, what the live actions below it do (ADR-0059): each
 * is refused first, listing the missing values and the one fetch that counts,
 * and writes only on a human's confirmation. A confirmation counts only a
 * fetch recorded after the refusal it answers, so a fetch run before acting
 * never does: the note says to run the fetch the refusal names, then confirm.
 * It names no fetch location; the refusal does.
 */
const HUMAN_ACTIONS_NOTE =
  "As a human, you may still take the actions below. Each is refused first, listing the " +
  "missing evidence and the one fetch that counts, and writes only once you run that fetch " +
  "after the refusal and then confirm.";

function ConfirmView({
  slug,
  anchorSha,
  revalidated,
  headSha,
  shaChanged,
  refreshOffered,
  brokenCitation,
  remedy,
  humanActions,
  configurationError,
  agentPicker,
  rebuildOffered,
  rebuildIsPrimary,
  agents,
  agentId,
  setAgentId,
  model,
  setModel,
  effort,
  setEffort,
  onRebuild,
  canRunAgent,
  wikiLocationBase,
}: {
  slug: string;
  anchorSha: string;
  revalidated: boolean;
  headSha: string | null;
  shaChanged: boolean;
  /** Whether the footer offers a Refresh, which needs a Stale Reference. */
  refreshOffered: boolean;
  /**
   * A cited symbol no longer resolves (the verdict says investigate), so the
   * verdict withholds Refresh: an anchored edit has nothing left to anchor on.
   */
  brokenCitation: boolean;
  /**
   * The Checkout remedy. It replaces the freshness paragraph, and with no
   * action to run there is no Agent to pick and no rebuild to offer.
   */
  remedy: CheckoutRemedyNotice | null;
  /** Fetch-then-confirm's human-only actions are on offer below the remedy. */
  humanActions: boolean;
  /** The clone's configuration error, which replaces the paragraph when set. */
  configurationError: string | null;
  /** Whether any action may run, so an Agent is worth picking. */
  agentPicker: boolean;
  /** Whether the verdict permits a rebuild at all. */
  rebuildOffered: boolean;
  /** The footer carries the rebuild as the primary action; no second button here. */
  rebuildIsPrimary: boolean;
  agents: Agent[] | null;
  agentId: string;
  setAgentId: (id: string) => void;
  model: string;
  setModel: (id: string) => void;
  effort: string;
  setEffort: (id: string) => void;
  onRebuild: () => void;
  canRunAgent: boolean;
  wikiLocationBase: string;
}) {
  return (
    <div className="space-y-5 p-5">
      <div className="rounded-md border border-border bg-muted/20 p-4">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Code freshness
        </p>
        <dl className="space-y-1 text-xs">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">
              {revalidated ? "Page verified at" : "Page generated at"}
            </dt>
            <dd className="font-mono">{anchorSha}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">Current HEAD</dt>
            <dd
              className={`font-mono ${shaChanged ? "text-amber-700 dark:text-amber-400" : ""}`}
            >
              {headSha ?? (
                <span className="text-muted-foreground">(not a git repo)</span>
              )}
            </dd>
          </div>
        </dl>
        {configurationError ? (
          // The one configuration error (ADR-0059:27): no reading of this
          // Page here is about its own code, so no freshness advice is given.
          <p className="mt-3 text-xs text-amber-800 dark:text-amber-300">{configurationError}</p>
        ) : remedy ? (
          // The instruction, once: the banner's reason already ends with it,
          // and this dialog prints nothing of that reason.
          <>
            <p className="mt-3 text-xs text-amber-800 dark:text-amber-300">
              {REMEDY_CAUSE[remedy.kind]} {remedy.instruction}
            </p>
            {humanActions && (
              <p className="mt-2 text-xs text-muted-foreground">{HUMAN_ACTIONS_NOTE}</p>
            )}
          </>
        ) : (
          <p
            className={`mt-3 text-xs ${
              shaChanged
                ? "text-amber-800 dark:text-amber-300"
                : "text-muted-foreground"
            }`}
          >
            {!shaChanged
              ? "The Page is at HEAD. Revalidation records that the current prose remains accurate without invoking an Agent."
              : refreshOffered
                ? `Code changed after this Page was ${revalidated ? "last verified" : "generated"}. Refresh will preserve unaffected prose and edit only what the stale evidence justifies.`
                : brokenCitation
                  ? `Code changed after this Page was ${revalidated ? "last verified" : "generated"}, and a cited symbol no longer resolves, so an anchored Refresh has nothing to anchor on. Revalidate if the Page is still accurate, or rebuild it.`
                  : `Code changed after this Page was ${revalidated ? "last verified" : "generated"}, but none of its citations did, so a Refresh would have no changed evidence to edit from. Revalidate if the Page is still complete, or rebuild it to pick up new material.`}
          </p>
        )}
      </div>

      {agentPicker && (
        <div>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Maintenance profile
          </p>
          <AgentModelField
            agents={agents}
            agentId={agentId}
            setAgentId={setAgentId}
            model={model}
            setModel={setModel}
            effort={effort}
            setEffort={setEffort}
          />
        </div>
      )}

      {rebuildOffered && (
        <div className="rounded-md border border-border px-3 py-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-medium">Rebuild full Page</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {rebuildIsPrimary
                  ? "Recommended for this Page by its freshness verdict. "
                  : "Explicit escape hatch for broad changes. "}
                This can rewrite{" "}
                <code className="font-mono">{pageFileLabel(slug, wikiLocationBase)}</code> completely.
              </p>
            </div>
            {!rebuildIsPrimary && (
              <button
                onClick={onRebuild}
                disabled={!canRunAgent}
                className="flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RotateCcw className="size-3" />
                Rebuild…
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
