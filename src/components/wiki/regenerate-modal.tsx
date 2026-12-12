"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type { GenProgress } from "@/lib/wiki/generation/gen-events";
import type { PageReview } from "@/lib/wiki/refresh/refresh-evidence";
import { GEN_PHASE_LABEL } from "./vocab";
import {
  needsFullRepair,
  runPageRefresh,
  runPageRevalidation,
} from "@/lib/wiki/refresh/page-refresh-client";
import { useAgents, type AgentChoice } from "./use-agents";
import { useGeneration } from "./use-generation";
import { GenerationProgress } from "./generation-progress";
import { AgentModelField } from "./agent-model-control";
import { ModalShell } from "./modal-shell";
import { pageFileLabel } from "@/lib/wiki/store/page-location";
import {
  REPAIR_ACTIONS,
  type FreshnessVerdict,
  type RepairAction,
} from "@/lib/wiki/freshness/freshness-verdict";
import { sameCommit } from "@/lib/wiki/freshness/freshness-summary";
import { remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement/placement-summary";
import type {
  CheckoutRemedyRefusal,
  MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";
import { MissingEvidenceConfirmButton, MissingEvidenceStep } from "./missing-evidence-step";
import { REPAIR_ACTION_LABEL } from "./vocab";
import { useConfirmableAction } from "./use-confirmable-action";
import { actionButtonVariants } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";

/** The action this dialog puts first. */
type PrimaryAction = Extract<RepairAction, "refresh" | "regenerate" | "revalidate">;

/**
 * The action the Freshness verdict recommends, when this dialog can run it.
 * Otherwise none. Never a default: with nothing
 * recommended, because nothing needs doing or because a Checkout remedy
 * withholds every write, putting Revalidation first would press a
 * stamp the verdict did not ask for, from a checkout that may be older than
 * the Page's evidence. Investigate is the banner's, not this dialog's.
 */
function primaryActionFor(recommended: RepairAction | null): PrimaryAction | null {
  return recommended === "investigate" ? null : recommended;
}

type Props = {
  open: boolean;
  onClose: () => void;
  slug: string;
  review?: PageReview | null;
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
   * The Page's Freshness verdict; null when none could be computed,
   * in which case nothing was judged, so nothing is withheld. The dialog offers
   * only what the verdict permits: its recommendation, which leads when the
   * dialog can run it, and its alternates; under a Checkout remedy
   * nothing, except under fetch-then-confirm its human-only actions, since this
   * dialog is a human's; in a clone that failed the `code.root` check nothing
   * at all.
   */
  verdict: FreshnessVerdict | null;
  /** The trunk the Page's evidence is judged against, which a confirmation and the remedy name; null without one. */
  trunk: string | null;
  /**
   * The clone's one `code.root` configuration error; null in the
   * code repository this wiki documents. Shown in place of the freshness
   * paragraph when the verdict says the clone failed the check.
   */
  identityError: string | null;
};

type LocalAction = "refresh" | "revalidate";

/** Every action whose `evidence-missing` refusal a human may confirm here. */
type ConfirmableAction = LocalAction | "regenerate";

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
  /**
   * The action wrote nothing. `retryable` is false for a Checkout refusal,
   * which every other action here would meet too until the checkout moves.
   */
  | { phase: "error"; message: string; needsFullRepair: boolean; retryable: boolean; reload?: boolean };

/**
 * Per-Page freshness modal. Localized Page refresh is the default
 * for a Page with Stale References, explicit Revalidation is the
 * zero-generation path, and complete rebuilding runs through the legacy
 * generation pipeline: an escape hatch, unless the Freshness verdict
 * recommends it, in which case it is the primary action.
 *
 * Every action it offers is one the verdict permits. Under a Checkout remedy
 * it permits none: each would stamp evidence read from a checkout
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
  review,
  title,
  anchorSha,
  revalidated,
  headSha,
  wikiLocationBase,
  verdict,
  trunk,
  identityError,
}: Props) {
  const recommended = verdict?.recommended ?? null;
  const alternates: readonly RepairAction[] = verdict ? verdict.alternates : REPAIR_ACTIONS;
  const humanOnly = verdict?.humanOnly ?? [];
  const remedy: CheckoutRemedyNotice | null = verdict?.remedy
    ? remedyNotice(verdict.remedy, trunk)
    : null;
  // The one configuration error when the placement named it, else the
  // verdict's reason for it.
  const configurationError = verdict?.wrongRepository ? (identityError ?? verdict.reason) : null;
  const router = useRouter();
  const [, startTransition] = useTransition();
  const choice = useAgents({ profile: "maintenance", enabled: open });
  const { selection, canRun: canRunAgent } = choice;
  // The `evidence-missing` refusal a human answers next, whichever
  // action met it: a refresh's or Revalidation's from its answer, a rebuild's
  // from how its generation run ended, reattached or not.
  const confirmable = useConfirmableAction<ConfirmableAction>();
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
    onOutcome: (outcome) => {
      if (!outcome.ok && outcome.cancelled) return;
      confirmable.settle("regenerate", outcome.ok ? null : outcome.refusal);
      if (outcome.ok) startTransition(() => router.refresh());
    },
  });
  const [local, setLocal] = useState<LocalState>({ phase: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  const localRunning = local.phase === "running";
  const running = localRunning || generationRunning;

  const resetAll = () => {
    setLocal({ phase: "idle" });
    confirmable.reset();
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
    if (running || !canRunAgent) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setLocal({ phase: "running", action: "refresh" });
    const result = await runPageRefresh(
      {
        slug,
        agent: selection,
        ...(confirmation ? { confirmation } : {}),
      },
      abort.signal,
    );
    abortRef.current = null;
    if (!result.ok) {
      if (confirmable.settle("refresh", result.refusal)) {
        setLocal({ phase: "idle" });
      } else {
        setLocal({
          phase: "error",
          message: result.error,
          needsFullRepair: needsFullRepair(result),
          retryable: result.refusal === null,
        });
      }
      return;
    }
    confirmable.settle("refresh", null);
    const answer = result.data;
    if (answer.status === "updated") {
      startTransition(() => router.refresh());
      setLocal({
        phase: "done",
        message: `Refreshed ${answer.editsApplied} localized edit${answer.editsApplied === 1 ? "" : "s"} in ${answer.attempts} attempt${answer.attempts === 1 ? "" : "s"}.`,
      });
    } else {
      setLocal({
        phase: "review",
        summary:
          answer.summary ||
          "The refresh Agent believes the existing Page remains accurate.",
        confirmation: confirmation ?? null,
      });
    }
  };

  const revalidate = async (confirmation?: MissingEvidenceConfirmation) => {
    if (running) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setLocal({ phase: "running", action: "revalidate" });
    const result = await runPageRevalidation(slug, abort.signal, confirmation, review ?? undefined);
    abortRef.current = null;
    if (!result.ok) {
      if (confirmable.settle("revalidate", result.refusal)) {
        setLocal({ phase: "idle" });
      } else {
        setLocal({
          phase: "error",
          message: result.error,
          needsFullRepair: false,
          retryable: result.refusal === null,
          reload: result.status === 409 && result.refusal === null &&
            (result.body as { status?: string } | undefined)?.status !== "busy",
        });
      }
      return;
    }
    confirmable.settle("revalidate", null);
    startTransition(() => router.refresh());
    const { verifiedAtSha, sourceClean } = result.data;
    setLocal({
      phase: "done",
      message: `Revalidated at ${verifiedAtSha}${sourceClean ? " from a committed-clean source snapshot" : " using current source hashes"}.`,
    });
  };

  const rebuild = (confirmation?: MissingEvidenceConfirmation) => {
    if (running || !canRunAgent) return;
    setLocal({ phase: "idle" });
    // The run that answers a rebuild's step replaces it on screen with its
    // progress; how that run ends settles the step again.
    confirmable.settle("regenerate", null);
    void runGeneration({
      agent: selection,
      overwriteSlug: slug,
      ...(confirmation ? { confirmation } : {}),
    });
  };

  if (!open) return null;

  const generationActive = progress.phase !== "idle";
  const generationProgress =
    generationActive &&
    progress.phase !== "done" &&
    progress.phase !== "error";
  const generationDone = progress.phase === "done";
  const generationError = progress.phase === "error";
  // The refusal a human answers next. Every action here waits while one is
  // pending, so at most one is; a second refusal replaces the first, read
  // time and all.
  const [waiting] = [...confirmable.pending];
  const pending: { action: ConfirmableAction; refusal: CheckoutRemedyRefusal } | null = waiting
    ? { action: waiting[0], refusal: waiting[1] }
    : null;
  const showingConfirm = local.phase === "idle" && !generationActive && pending === null;
  // One commit however each side abbreviates it: HEAD arrives at the basis
  // label's length, an anchor at whatever length it was stamped.
  const shaChanged = !!headSha && !sameCommit(headSha, anchorSha);
  // Under fetch-then-confirm a human may still act: the verdict
  // lists those actions as humanOnly, and this dialog is a human's.
  const humanActions = remedy?.kind === "fetch-then-confirm" && humanOnly.length > 0;
  // Nothing may run: a clone of another repository, or a remedy only a
  // checkout move resolves.
  const withheld = configurationError !== null || (remedy !== null && !humanActions);
  const primary =
    remedy || configurationError ? null : primaryActionFor(recommended);
  // What the verdict permits: its recommendation and its alternates; under
  // fetch-then-confirm the human-only actions; and nothing at all under any
  // other remedy, whose alternates are empty, or in a mis-pointed clone.
  const permits = (action: RepairAction) =>
    configurationError !== null
      ? false
      : remedy
        ? humanActions && humanOnly.includes(action)
        : recommended === action || alternates.includes(action);
  const refreshOffered = permits("refresh");
  const confirmNeedsAgent = pending !== null && pending.action !== "revalidate";

  const confirm = () => {
    if (!pending) return;
    const send: Record<ConfirmableAction, (confirmation: MissingEvidenceConfirmation) => void> = {
      refresh: (confirmation) => void refresh(confirmation),
      revalidate: (confirmation) => void revalidate(confirmation),
      regenerate: rebuild,
    };
    confirmable.confirm(pending.action, send[pending.action]);
  };

  const footerStatus = footerStatusFor({
    showingConfirm,
    withheld: withheld ? (configurationError !== null ? "configuration" : "remedy") : null,
    humanActions,
    pending: pending !== null,
    canRunAgent,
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
            {primary ? REPAIR_ACTION_LABEL[primary] : "Freshness of"} &ldquo;{title}&rdquo;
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
                  disabled={review === null}
                  title={review === null ? "Some referenced files could not be read. Restore them and reload before confirming." : undefined}
                  className={actionButtonVariants({ variant: primary === "revalidate" ? "primary" : "secondary" })}
                >
                  <FileCheck2 className="size-3" />
                  {review === null ? "Cannot confirm missing source" : "Content is still accurate"}
                </button>
              )}
              {refreshOffered && (
                <button
                  onClick={() => void refresh()}
                  disabled={!canRunAgent}
                  className={actionButtonVariants({ variant: primary === "refresh" ? "primary" : "secondary" })}
                >
                  <RefreshCw className="size-3" />
                  Refresh affected content
                </button>
              )}
              {primary === "regenerate" && (
                <button
                  onClick={() => rebuild()}
                  disabled={!canRunAgent}
                  className={actionButtonVariants()}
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
              <MissingEvidenceConfirmButton
                refusal={pending.refusal}
                trunk={trunk}
                onConfirm={confirm}
                disabled={confirmNeedsAgent && !canRunAgent}
                className={actionButtonVariants()}
              />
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
                className={actionButtonVariants()}
              >
                <FileCheck2 className="size-3" />
                Confirm and Revalidate
              </button>
            </>
          )}

          {local.phase === "done" && (
            <button
              onClick={closeAndReset}
              className={actionButtonVariants()}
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
              {local.reload ? (
                <button onClick={() => window.location.reload()} className={actionButtonVariants()}>
                  Reload to review
                </button>
              ) : local.needsFullRepair && !withheld ? (
                <button
                  onClick={() => rebuild()}
                  disabled={!canRunAgent}
                  className={actionButtonVariants()}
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
              onClick={closeAndReset}
              className={actionButtonVariants()}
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
                  className={actionButtonVariants()}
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
          detail={review?.detail}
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
          choice={choice}
          onRebuild={() => rebuild()}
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
            <span className="min-w-0 break-words">{local.message}</span>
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
 * running through the generation pipeline. The two machines are disjoint: a
 * local phase past `idle` means no rebuild is in flight, and vice versa.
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
    error: () => "Freshness action did not write the Page.",
  };
  if (local.phase !== "idle") return localStatus[local.phase](local);

  // Only a rebuild is left: `showingConfirm` already excluded an idle pipeline.
  if (progress.phase === "done") {
    return `Rebuilt in ${progress.attempts} attempt${progress.attempts === 1 ? "" : "s"}.`;
  }
  if (progress.phase === "error") return "Full Page rebuild failed.";
  if (progress.phase === "idle") return null;
  return GEN_PHASE_LABEL[progress.phase];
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
 * Under fetch-then-confirm, what the live actions below it do: each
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
  detail,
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
  choice,
  onRebuild,
  wikiLocationBase,
}: {
  slug: string;
  detail?: PageReview["detail"];
  anchorSha: string;
  revalidated: boolean;
  headSha: string | null;
  shaChanged: boolean;
  /** Whether the footer offers a Refresh, which the verdict permits only where it can run. */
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
  rebuildOffered: boolean;
  /** The footer carries the rebuild as the primary action; no second button here. */
  rebuildIsPrimary: boolean;
  /** The Maintenance Agent every action but Revalidation runs. */
  choice: AgentChoice;
  onRebuild: () => void;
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
        {detail && detail.fileCount > 0 && (
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer text-muted-foreground">
              Confirmation checks {detail.fileCount} source {detail.fileCount === 1 ? "file" : "files"}
            </summary>
            <ul className="mt-2 space-y-1 break-all font-mono">
              {detail.files.map(file => <li key={file.path}>{file.path}</li>)}
            </ul>
            {detail.fileCount > detail.files.length && (
              <p className="mt-1 text-muted-foreground">And {detail.fileCount - detail.files.length} more files</p>
            )}
          </details>
        )}
        {configurationError ? (
          // The one configuration error: no reading of this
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
          <AgentModelField choice={choice} />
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
                disabled={!choice.canRun}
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
