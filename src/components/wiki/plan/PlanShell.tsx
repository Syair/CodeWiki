"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import type {
  OutlineStateSnapshot,
  OutlinePhase,
  PlanningIntent,
} from "./types";
import { isTerminalPhase } from "./types";
import { readActionResponse } from "@/lib/http/action-result";
import { readAgentSelection, useAgents } from "../use-agents";
import { SurveyView } from "./SurveyView";
import { ReviewView } from "./ReviewView";
import { BatchProgressView } from "./BatchProgressView";
import { SummaryView } from "./SummaryView";
import { RunModelBadge } from "./RunModelBadge";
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

const POLL_INTERVAL_MS = 1000;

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
  const [state, setState] = useState<OutlineStateSnapshot | null>(null);
  const [pendingScopedLaunch, setPendingScopedLaunch] =
    useState<ScopedPlanLaunch | null>(initialScopedLaunch);
  const {
    agents,
    agentId: selectedAgentId,
    setAgentId: setSelectedAgentId,
    model: selectedModel,
    setModel: setSelectedModel,
    effort: selectedEffort,
    setEffort: setSelectedEffort,
  } = useAgents({ profile: "planning" });
  const [actionError, setActionError] = useState<string | null>(null);
  const [pageBudget, setPageBudget] = useState<PlanningBatchPreset>(8);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateEtagRef = useRef<string | null>(null);
  const stateRequestRef = useRef(false);
  const mountedRef = useRef(false);

  const fetchState = useCallback(async () => {
    if (stateRequestRef.current) return;
    stateRequestRef.current = true;
    try {
      const headers = stateEtagRef.current
        ? { "If-None-Match": stateEtagRef.current }
        : undefined;
      const res = await fetch("/api/outline/state", {
        cache: "no-store",
        ...(headers ? { headers } : {}),
      });
      if (res.status === 304 || res.status !== 200) return;
      if (!mountedRef.current) return;
      const etag = res.headers.get("ETag");
      if (etag && /^"[^"]+"$/.test(etag)) stateEtagRef.current = etag;
      const data = (await res.json()) as OutlineStateSnapshot;
      if (!mountedRef.current) return;
      setState(data);
    } catch {
      // network blip — keep polling
    } finally {
      stateRequestRef.current = false;
    }
  }, []);

  // Initial state load (agents come from useAgents). setState happens inside
  // an async callback. This is the canonical fetch-on-mount path.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  // Polling while non-terminal.
  const phase = state?.phase;
  useEffect(() => {
    if (!phase) return;
    let cancelled = false;
    const stopPoll = () => {
      if (pollRef.current) {
        clearTimeout(pollRef.current);
        pollRef.current = null;
      }
    };
    if (isTerminalPhase(phase)) {
      stopPoll();
      return stopPoll;
    }

    const schedule = () => {
      if (cancelled || pollRef.current) return;
      pollRef.current = setTimeout(() => {
        pollRef.current = null;
        void fetchState().finally(schedule);
      }, POLL_INTERVAL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      stopPoll();
    };
  }, [phase, fetchState]);

  const agent = agents?.find((a) => a.id === selectedAgentId) ?? null;
  const writingSelection = agents
    ? readAgentSelection(agents, "generation")
    : { agentId: "", model: "", effort: "" };
  const writingAgent =
    agents?.find((candidate) => candidate.id === writingSelection.agentId) ?? null;

  const handleStart = async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: agent.id,
        model: selectedModel || undefined,
        effort: selectedEffort || undefined,
        intent: { kind: "default" } satisfies PlanningIntent,
        pageBudget,
      }),
    });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      // A 409 means a run is already in flight that this view didn't know
      // about — re-fetch so the UI repaints to that run (where Cancel lives)
      // instead of stranding the user on the start screen.
      void fetchState();
      return;
    }
    void fetchState();
  };

  const handleStartCoverage = useCallback(async () => {
    if (!agent) return;
    setPendingScopedLaunch({ scope: "coverage" });
    setActionError(null);
    try {
      const res = await fetch("/api/outline/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: agent.id,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          intent: { kind: "coverage" } satisfies PlanningIntent,
          pageBudget,
        }),
      });
      const result = await readActionResponse<OutlineStateSnapshot>(res);
      if (!result.ok) {
        setActionError(result.error);
        void fetchState();
        return;
      }
      // Mutation responses already carry the current snapshot. Using it avoids
      // a redundant GET before the planning workspace can render.
      setState(result.data);
    } catch {
      setActionError("Couldn’t start Coverage planning.");
      void fetchState();
    } finally {
      setPendingScopedLaunch(null);
    }
  }, [agent, selectedModel, selectedEffort, pageBudget, fetchState]);

  const handleStartArea = useCallback(
    async (slug: string) => {
      if (!agent) return;
      setPendingScopedLaunch({ scope: "area", slug });
      setActionError(null);
      try {
        const res = await fetch("/api/outline/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agentId: agent.id,
            model: selectedModel || undefined,
            effort: selectedEffort || undefined,
            intent: { kind: "area", slug } satisfies PlanningIntent,
            pageBudget,
          }),
        });
        const result = await readActionResponse<OutlineStateSnapshot>(res);
        if (!result.ok) {
          setActionError(result.error);
          void fetchState();
          return;
        }
        setState(result.data);
      } catch {
        setActionError("Couldn’t start Area planning.");
        void fetchState();
      } finally {
        setPendingScopedLaunch(null);
      }
    },
    [agent, selectedModel, selectedEffort, pageBudget, fetchState],
  );

  const handleStartDiscovery = useCallback(async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: agent.id,
        model: selectedModel || undefined,
        effort: selectedEffort || undefined,
        intent: { kind: "discovery" } satisfies PlanningIntent,
      }),
    });
    const result = await readActionResponse<OutlineStateSnapshot>(res);
    if (!result.ok) {
      setActionError(result.error);
      void fetchState();
      setPendingScopedLaunch(null);
      return;
    }
    setState(result.data);
    setPendingScopedLaunch(null);
  }, [agent, selectedModel, selectedEffort, fetchState]);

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
    // action's setState (error/refetch) is the whole point, same as the
    // initial fetchState effect above.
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
    if (!writingAgent) {
      setActionError("No Page writing Agent is available. Check Model setup.");
      return;
    }
    setActionError(null);
    const res = await fetch("/api/outline/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: writingAgent.id,
        model: writingSelection.model || undefined,
        effort: writingSelection.effort || undefined,
        pageIds,
      }),
    });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    void fetchState();
  };

  const handleRepropose = async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/re-propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: agent.id,
        model: selectedModel || undefined,
        effort: selectedEffort || undefined,
      }),
    });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    void fetchState();
  };

  const handleCancel = async () => {
    setActionError(null);
    const res = await fetch("/api/outline/cancel", { method: "POST" });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    void fetchState();
  };

  const handleRetry = async (pageId: string) => {
    if (!writingAgent) {
      setActionError("No Page writing Agent is available. Check Model setup.");
      return;
    }
    setActionError(null);
    const res = await fetch("/api/outline/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: writingAgent.id,
        model: writingSelection.model || undefined,
        effort: writingSelection.effort || undefined,
        pageId,
      }),
    });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    void fetchState();
  };

  const handleRetryCategorize = async () => {
    if (!writingAgent) {
      setActionError("No Page writing Agent is available. Check Model setup.");
      return;
    }
    setActionError(null);
    const res = await fetch("/api/outline/categorize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: writingAgent.id,
        model: writingSelection.model || undefined,
        effort: writingSelection.effort || undefined,
      }),
    });
    const result = await readActionResponse<OutlineStateSnapshot>(res);
    if (!result.ok) {
      setActionError(result.error);
      // The op records the new reason on the run; re-read so the notice matches.
      void fetchState();
      return;
    }
    setState(result.data);
  };

  const handleStartOver = async () => {
    setActionError(null);
    const res = await fetch("/api/outline/cancel", { method: "POST" });
    const result = await readActionResponse<OutlineStateSnapshot>(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    setState(result.data);
  };

  if (pendingScopedLaunch) {
    return <ScopedPlanSkeleton launch={pendingScopedLaunch} />;
  }

  if (!state) {
    // This is the *server-rendered* Plan page: the phase comes from a fetch, so
    // every first paint lands here and every later phase view supplies its own
    // visible h1. Without a heading in this branch the route had none at all on
    // arrival. Hidden rather than shown, so the spinner stays the whole design.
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
          onMutated={fetchState}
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
          onStartOver={handleStartOver}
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
          onStartOver={handleStartOver}
          onRepropose={
            state.surveyMarkdown || state.scope?.kind === "batch" || state.scope?.kind === "area"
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
