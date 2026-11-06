"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import type {
  OutlineStateSnapshot,
  OutlinePhase,
  PlanningIntent,
} from "./types";
// Pure rule, no runtime state — safe to pull into the client bundle.
import { isPrePublicationPhase } from "@/lib/wiki/outline-phase";
import { useAgentSettings } from "../use-agents";
import { SurveyView } from "./SurveyView";
import { ReviewView } from "./ReviewView";
import { BatchProgressView } from "./BatchProgressView";
import { SummaryView } from "./SummaryView";
import { RunModelBadge } from "./RunModelBadge";
import {
  usePlanningSession,
} from "./use-planning-session";
import type { AgentSelection } from "@/lib/agents/preferences";
import {
  type PlanningBatchPreset,
  type PlanningQueueSummary,
} from "@/lib/wiki/planning-queue";
import {
  ActionErrorBanner,
  CancelStrip,
  CoverageScopeBanner,
  ErrorView,
  IdleView,
  ScopedPlanSkeleton,
} from "./plan-shell-views";

export type ScopedPlanLaunch =
  | { scope: "coverage" }
  | { scope: "area"; slug: string }
  | { scope: "discovery" };

export function PlanShell({
  initialScopedLaunch = null,
  initialWikiDescriptor,
}: {
  initialScopedLaunch?: ScopedPlanLaunch | null;
  initialWikiDescriptor: { pageCount: number; queueSummary: PlanningQueueSummary | null };
}) {
  // Transport, polling, and error/snapshot policy belong to the Planning
  // client Adapter (COD-198); this shell composes agent selection and the
  // phase views on top of it.
  const session = usePlanningSession();
  const {
    state,
    error: actionError,
    setError: setActionError,
    loadError,
    refresh,
  } = session;
  const [pendingScopedLaunch, setPendingScopedLaunch] =
    useState<ScopedPlanLaunch | null>(initialScopedLaunch);
  // Planning needs *two* profile selections — the planning Agent it surveys
  // and outlines with, and the generation Agent every published Page is
  // written by. `useAgentSettings` already resolves every profile from one
  // detection read and one preferences subscription, so both come from it;
  // pairing `useAgents` with a bare `readAgentSelection` meant one selection
  // tracked preference changes and the other only re-read on render.
  const {
    agents,
    selections,
    setAgentId,
    setModel: setProfileModel,
    setEffort: setProfileEffort,
  } = useAgentSettings();
  const {
    agentId: selectedAgentId,
    model: selectedModel,
    effort: selectedEffort,
  } = selections.planning;
  const setSelectedAgentId = useCallback(
    (id: string) => setAgentId("planning", id),
    [setAgentId],
  );
  const setSelectedModel = useCallback(
    (model: string) => setProfileModel("planning", model),
    [setProfileModel],
  );
  const setSelectedEffort = useCallback(
    (effort: string) => setProfileEffort("planning", effort),
    [setProfileEffort],
  );
  const [pageBudget, setPageBudget] = useState<PlanningBatchPreset>(8);

  const agent = agents?.find((a) => a.id === selectedAgentId) ?? null;
  const writingSelection = selections.generation;
  const writingAgent =
    agents?.find((candidate) => candidate.id === writingSelection.agentId) ?? null;

  /** The planning Agent as the session's mutations take it. */
  const planningSelection: AgentSelection | null = agent
    ? { agentId: agent.id, model: selectedModel, effort: selectedEffort }
    : null;
  /** The Page-writing Agent: approve, retry, and categorization run under it. */
  const writingRunSelection: AgentSelection | null = writingAgent
    ? {
        agentId: writingAgent.id,
        model: writingSelection.model,
        effort: writingSelection.effort,
      }
    : null;

  const NO_WRITING_AGENT = "No Page writing Agent is available. Check Model setup.";

  const startPlanning = useCallback(
    async (intent: PlanningIntent) => {
      if (!planningSelection) return;
      await session.start({
        intent,
        agent: planningSelection,
        // Discovery sizes its own batch from what it finds.
        ...(intent.kind === "discovery" ? {} : { pageBudget }),
      });
    },
    // `session` is rebuilt each render; its members are stable callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [planningSelection?.agentId, planningSelection?.model, planningSelection?.effort, pageBudget],
  );

  /** A scoped start shows the workspace skeleton until the run is installed. */
  const startScoped = useCallback(
    async (intent: PlanningIntent, launch: ScopedPlanLaunch) => {
      setPendingScopedLaunch(launch);
      try {
        await startPlanning(intent);
      } finally {
        setPendingScopedLaunch(null);
      }
    },
    [startPlanning],
  );

  const handleStart = () => startPlanning({ kind: "default" });
  const handleStartCoverage = useCallback(
    () => startScoped({ kind: "coverage" }, { scope: "coverage" }),
    [startScoped],
  );
  const handleStartArea = useCallback(
    (slug: string) => startScoped({ kind: "area", slug }, { scope: "area", slug }),
    [startScoped],
  );
  const handleStartDiscovery = useCallback(
    () => startScoped({ kind: "discovery" }, { scope: "discovery" }),
    [startScoped],
  );

  // Scoped entry (COD-69/COD-71): the Coverage view and Area overview link here
  // with ?scope=coverage or ?scope=area&slug=<overview>. When we land idle with
  // an agent ready, auto-start the scoped run once, then strip the query so a
  // refresh doesn't relaunch. If a run is already in flight, don't clobber it.
  const scopedAutoStartRef = useRef(false);
  useEffect(() => {
    if (!initialScopedLaunch) return;
    if (scopedAutoStartRef.current) return;
    if (!state || agents === null) return;
    if (typeof window === "undefined") return;
    scopedAutoStartRef.current = true;
    window.history.replaceState(null, "", window.location.pathname);
    if (!agent || state.phase !== "idle") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingScopedLaunch(null);
      return;
    }
    // Canonical "run an action once on mount from a navigation param" — the
    // action's state update is the whole point, same as the initial read.
    if (initialScopedLaunch.scope === "coverage") void handleStartCoverage();
    else if (initialScopedLaunch.scope === "area") void handleStartArea(initialScopedLaunch.slug);
    else void handleStartDiscovery();
  }, [
    initialScopedLaunch,
    state,
    agents,
    agent,
    handleStartCoverage,
    handleStartArea,
    handleStartDiscovery,
  ]);

  const handleApprove = async (pageIds: string[]) => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.approve({ agent: writingRunSelection, pageIds });
  };

  const handleRepropose = async () => {
    if (!planningSelection) return;
    await session.repropose(planningSelection);
  };

  const handleCancel = async () => {
    await session.cancel();
  };

  const handleRetry = async (pageId: string) => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.retry({ agent: writingRunSelection, pageId });
  };

  const handleRetryCategorize = async () => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.retryCategorize(writingRunSelection);
  };

  if (pendingScopedLaunch && !loadError) {
    return <ScopedPlanSkeleton launch={pendingScopedLaunch} />;
  }

  if (!state) {
    // This is the *server-rendered* Plan page: the phase comes from a fetch, so
    // every first paint lands here and every later phase view supplies its own
    // visible h1. Without a heading in this branch the route had none at all on
    // arrival.
    if (loadError) {
      return (
        <div
          className="mx-auto flex h-full max-w-md flex-col items-center justify-center px-8 text-center"
          role="alert"
        >
          <h1 className="text-xl font-semibold tracking-tight">Plan pages</h1>
          <p className="mt-3 text-sm text-muted-foreground">
            Unable to load planning state
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{loadError}</p>
          <button
            type="button"
            onClick={() => void refresh()}
            className="mt-5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            Retry
          </button>
        </div>
      );
    }

    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        <h1 className="sr-only">Plan pages</h1>
        <Loader2 className="mr-2 size-4 animate-spin" />
        Loading…
      </div>
    );
  }

  const areaReplanSlug = state.scope?.kind === "area" ? state.scope.overviewSlug : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {actionError && (
        <ActionErrorBanner
          message={actionError}
          onDismiss={() => setActionError(null)}
        />
      )}

      {(state.scope?.kind === "batch" || state.scope?.kind === "area") && state.phase !== "idle" && (
        <CoverageScopeBanner
          scope={state.scope.coverage}
          areaTitle={state.scope.kind === "area" ? state.scope.areaTitle : undefined}
        />
      )}

      {(state.scope?.kind === "batch" || state.scope?.kind === "area") &&
        state.scope.partitionDrift &&
        state.phase !== "idle" && (
          <div className="border-b border-amber-200 bg-amber-50 px-6 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
            Some files are Unmapped. Planning can continue, but the current Area partition may be stale.{" "}
            <Link href="/wiki/coverage" className="font-medium underline">Review Coverage</Link>
          </div>
        )}

      {state.phase !== "idle" &&
      state.phase !== "batching" &&
      state.phase !== "categorizing" &&
      state.runAgent ? (
        <div className="flex items-center gap-3 border-b border-border bg-muted/10 px-6 py-2">
          <RunModelBadge runAgent={state.runAgent} />
          <span className="text-[10px] text-muted-foreground">
              Locked for this run; Model setup changes apply to the next CLI invocation.
          </span>
        </div>
      ) : null}

      {state.phase === "idle" && (
          <IdleView
            agents={agents}
            agent={agent}
          setSelectedAgentId={setSelectedAgentId}
          model={selectedModel}
          setModel={setSelectedModel}
          effort={selectedEffort}
          setEffort={setSelectedEffort}
          existingPagesCount={initialWikiDescriptor.pageCount}
          queueSummary={initialWikiDescriptor.queueSummary}
          pageBudget={pageBudget}
          setPageBudget={setPageBudget}
          onStart={handleStart}
          onDiscovery={handleStartDiscovery}
        />
      )}

      {(state.phase === "surveying" || state.phase === "outlining") && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <CancelStrip
            label={
              state.phase === "surveying"
                ? "Surveying codebase…"
                : "Drafting page proposals…"
            }
            usage={state.tokenUsage}
            onCancel={handleCancel}
          />
          <SurveyView state={state} />
        </div>
      )}

      {state.phase === "review" && (
          <ReviewView
            state={state}
            agent={agent}
          onEdit={session.edit}
          onDecide={session.decide}
          onApprove={handleApprove}
          onRepropose={handleRepropose}
          onCancel={handleCancel}
        />
      )}

      {(state.phase === "batching" || state.phase === "categorizing") && (
          <BatchProgressView
            state={state}
            agent={writingAgent}
          onCancel={handleCancel}
          onRetry={handleRetry}
        />
      )}

      {state.phase === "summary" && (
          <SummaryView
            state={state}
            agent={writingAgent}
          onCancel={handleCancel}
          onRetry={handleRetry}
          onRetryCategorize={handleRetryCategorize}
          onStartOver={handleCancel}
          onReplan={
            areaReplanSlug
              ? () => handleStartArea(areaReplanSlug)
              : state.scope?.kind === "discovery"
                ? handleStartDiscovery
                : handleStartCoverage
          }
        />
      )}

      {state.phase === "error" && (
        <ErrorView
          state={state}
          phaseAtError={describePriorPhase(state)}
          onStartOver={handleCancel}
          onRepropose={
            canReproposeAfterError(state) &&
            (state.surveyMarkdown || state.scope?.kind === "batch" || state.scope?.kind === "area")
              ? handleRepropose
              : undefined
          }
        />
      )}
    </div>
  );
}

/**
 * The phase the failed run was in. `setError` records it, so this reads it
 * rather than inferring it — the inference below can only name phases that
 * leave an artefact behind, which is why a failure in `categorizing` used to
 * report `batching`. It stays as the fallback for runs that failed before the
 * phase was recorded (a state carried across a dev hot reload).
 */
function describePriorPhase(state: OutlineStateSnapshot): OutlinePhase | null {
  if (state.errorPhase) return state.errorPhase;
  if (state.batch.length > 0) return "batching";
  if (state.draftPages.length > 0) return "outlining";
  if (state.surveyMarkdown) return "surveying";
  return null;
}

/**
 * Whether the error view may offer Re-propose. Mirrors the server's rule in
 * `reproposePlanning`: a run that failed after approval (`batching`,
 * `categorizing`) has already published Pages, so re-proposing it is refused
 * with a 409. Hiding the button spares the round trip; the banner still shows
 * the server's message if a stale view sends the request anyway.
 */
function canReproposeAfterError(state: OutlineStateSnapshot): boolean {
  const phaseAtError = describePriorPhase(state);
  return phaseAtError === null || isPrePublicationPhase(phaseAtError);
}
