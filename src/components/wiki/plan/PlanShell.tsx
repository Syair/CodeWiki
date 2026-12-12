"use client";

import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
// Pure rule, no runtime state — safe to pull into the client bundle.
import { isPrePublicationPhase } from "@/lib/wiki/planning/outline-phase";
import { useAgentSettings, useProfileAgent } from "../use-agents";
import { SurveyView } from "./SurveyView";
import { ReviewView } from "./ReviewView";
import { BatchProgressView } from "./BatchProgressView";
import { SummaryView } from "./SummaryView";
import { RunModelBadge } from "./RunModelBadge";
import { FeaturePlanView } from "./FeaturePlanView";
import type { FeaturePlan } from "@/lib/wiki/planning/feature-plan";
import {
  usePlanningSession,
} from "./use-planning-session";
import type { AgentSelection } from "@/lib/agents/preferences";
import type { PlanningQueueSummary } from "@/lib/wiki/planning/planning-queue";
import { DEFAULT_PAGE_BUDGET, isScoutPlan, type PlanningBatchPreset } from "@/lib/wiki/planning/planning-contract";
import {
  ActionErrorBanner,
  CancelStrip,
  CoverageScopeBanner,
  ErrorView,
  IdleView,
  planningScopeLabel,
} from "./plan-shell-views";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";
import type { OutlinePhase } from "@/lib/wiki/planning/outline-phase";
import type { PlanningIntent, ScopedPlanIntent } from "@/lib/wiki/page/page-url";
import { Link } from "@/components/wiki/project-link";
import type { FeatureMapLoad } from "@/lib/wiki/feature-map/load";

export function PlanShell({
  featurePlan,
  initialScopedLaunch = null,
  initialBudget = DEFAULT_PAGE_BUDGET,
  initialWikiDescriptor,
}: {
  featurePlan?: FeaturePlan | null;
  initialScopedLaunch?: ScopedPlanIntent | null;
  initialBudget?: PlanningBatchPreset;
  initialWikiDescriptor: {
    pageCount: number;
    queueSummary: PlanningQueueSummary | null;
    /** How the Feature map file reads; absent where the caller did not look. */
    featureMap?: FeatureMapLoad["status"];
  };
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
  // Planning needs *two* profiles — the planning Agent it surveys and
  // outlines with, and the generation Agent every published Page is written
  // by. Both come from one `useAgentSettings` (one detection read, one
  // preferences subscription), so both track preference changes.
  const settings = useAgentSettings();
  const planning = useProfileAgent(settings, "planning");
  const writing = useProfileAgent(settings, "generation");
  const [pageBudget, setPageBudget] = useState(initialBudget);

  /** The planning Agent as the session's mutations take it. */
  const planningSelection: AgentSelection | null = planning.canRun
    ? planning.selection
    : null;
  /** The Page-writing Agent: approve, retry, and categorization run under it. */
  const writingRunSelection: AgentSelection | null = writing.canRun
    ? writing.selection
    : null;

  const NO_WRITING_AGENT = "No Page writing Agent is available. Check Model setup.";

  // A URL describes a form. Only an explicit button press authorizes a run.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  const startPlanning = async (intent: PlanningIntent) => {
    if (!planningSelection || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await session.start({
        intent,
        ...(featurePlan?.pageCount === 0
          ? { initialFeature: { featureId: featurePlan.featureId, token: featurePlan.token } } : {}),
        agent: planningSelection,
        ...(intent.kind === "discovery" ? {} : { pageBudget }),
      });
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleStart = () => startPlanning(
    initialWikiDescriptor.pageCount > 0 && initialScopedLaunch ? initialScopedLaunch : { kind: "default" },
  );
  const handleStartCoverage = () => startPlanning({ kind: "coverage" });
  const handleStartArea = (slug: string) => startPlanning({ kind: "area", slug });
  const handleStartDiscovery = () => startPlanning({ kind: "discovery" });
  const changeBudget = (next: PlanningBatchPreset) => {
    setPageBudget(next);
    const url = new URL(window.location.href);
    url.searchParams.set("budget", String(next));
    window.history.replaceState(window.history.state, "", url);
  };

  const handleApprove = async (pageIds: string[]) => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.approve({ agent: writingRunSelection, pageIds });
  };

  const handleRepropose = async () => {
    if (!planningSelection) return;
    await session.repropose(planningSelection);
  };

  const handleCancel = async () => {
    const reset = await session.cancel();
    // Bootstrap may have created the very Page the Feature needs. Refresh
    // the server-derived reuse choices without starting another run.
    if (reset && featurePlan && (state?.phase === "summary" || actionError)) window.location.reload();
  };

  const handleRetry = async (pageId: string) => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.retry({ agent: writingRunSelection, pageId });
  };

  const handleRetryCategorize = async () => {
    if (!writingRunSelection) return setActionError(NO_WRITING_AGENT);
    await session.retryCategorize(writingRunSelection);
  };

  if (!state) {
    // This is the *server-rendered* Plan page: the phase comes from a fetch, so
    // every first paint lands here and every later phase view supplies its own
    // visible h1. Without a heading in this branch the route would have none at
    // all on arrival.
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
  const featureScope = state.scope?.kind === "feature" ? state.scope : null;
  const initialFeature = state.scope?.kind === "bootstrap" ? state.scope.feature : undefined;
  const returnFeature = featurePlan ?? featureScope ?? initialFeature;
  const bootstrap = featurePlan?.pageCount === 0 && !featurePlan.complete;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {returnFeature && (
        <div className="max-h-28 shrink-0 overflow-y-auto border-b px-4 py-2 text-xs [overflow-wrap:anywhere]">
          <Link prefetch={false} href={returnFeature.href} className="font-medium underline">Return to {returnFeature.name}</Link>
          {bootstrap && state.phase === "idle" && (
            <p className="mt-1">Build the initial wiki first. Then check for an existing Page or review a proposal for this Feature.</p>
          )}
          {featurePlan && state.phase === "summary" && featureScope?.featureId !== featurePlan.featureId && (
            <button type="button" className="ml-3 font-medium underline" onClick={() => void handleCancel()}>
              Continue with {featurePlan.name}
            </button>
          )}
          {featurePlan && state.phase !== "summary" && state.phase !== "idle" && featureScope?.featureId !== featurePlan.featureId && (
            <p className="mt-1">Finish this run to continue with {featurePlan.name}. No extra run is queued.</p>
          )}
        </div>
      )}
      {initialScopedLaunch && state.phase !== "idle" && !starting && (
        <p role="status" className="shrink-0 border-b px-4 py-2 text-xs [overflow-wrap:anywhere]">
          {planningScopeLabel(initialScopedLaunch)} is available after this run. No extra run is queued.
        </p>
      )}
      {actionError && (
        <ActionErrorBanner
          message={actionError}
          onDismiss={() => setActionError(null)}
        />
      )}

      {state.featureOmissions && (state.phase === "review" || state.phase === "summary") && (
        <p className="shrink-0 border-b px-4 py-2 text-xs text-muted-foreground">
          To fit the Planning brief, {state.featureOmissions.total} Features were left out
          {" "}({state.featureOmissions.pending} waiting for a Page or State chart)
          and {state.featureOmissions.unknowns} map unknowns were skipped.{" "}
          <Link href="/wiki/features" className="underline">Choose a Feature to plan it directly</Link>.
        </p>
      )}

      {isScoutPlan(state.scope) && state.phase !== "idle" && (
        <CoverageScopeBanner
          scope={state.scope.coverage}
          areaTitle={state.scope.kind === "area" ? state.scope.areaTitle : undefined}
        />
      )}

      {isScoutPlan(state.scope) &&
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

      {state.phase === "idle" && featurePlan !== undefined && !bootstrap && (
        <FeaturePlanView key={featurePlan?.token} plan={featurePlan} writing={writing} submit={session.feature} />
      )}
      {state.phase === "idle" && (featurePlan === undefined || bootstrap) && (
        <IdleView
          intent={initialScopedLaunch}
          starting={starting}
          choice={planning}
          existingPagesCount={initialWikiDescriptor.pageCount}
          queueSummary={initialWikiDescriptor.queueSummary}
          featureMap={initialWikiDescriptor.featureMap}
          pageBudget={pageBudget}
          setPageBudget={changeBudget}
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
            key={session.reviewEpoch}
            updatedReview={session.updatedReview}
            acceptReview={session.acceptReview}
            state={state}
            choice={planning}
            writing={writing}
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
            canRun={writing.canRun}
          onCancel={handleCancel}
          onRetry={handleRetry}
        />
      )}

      {state.phase === "summary" && (
          <SummaryView
            state={state}
            canRun={writing.canRun}
          onCancel={handleCancel}
          onRetry={handleRetry}
          onRetryCategorize={handleRetryCategorize}
          onStartOver={handleCancel}
          onReplan={
            featureScope || featurePlan ? undefined : areaReplanSlug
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
            (state.surveyMarkdown || isScoutPlan(state.scope))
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
 * leave an artefact behind, so a failure in `categorizing` would read as
 * `batching`. It stays as the fallback for runs that failed before the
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
