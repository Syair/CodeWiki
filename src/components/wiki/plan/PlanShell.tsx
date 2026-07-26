"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Sparkles,
  Loader2,
  AlertCircle,
  ArrowRight,
  RefreshCw,
  Gauge,
} from "lucide-react";
import type {
  OutlineStateSnapshot,
  OutlinePhase,
  CoverageScope,
  PlanningIntent,
} from "./types";
import { isTerminalPhase } from "./types";
import { readActionResponse } from "@/lib/http/action-result";
import { useAgents, type Agent } from "../use-agents";
import { AgentModelField } from "../agent-model-control";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { SurveyView } from "./SurveyView";
import { ReviewView } from "./ReviewView";
import { BatchProgressView } from "./BatchProgressView";
import { SummaryView } from "./SummaryView";
import { TokenUsageBadge } from "./TokenUsageBadge";
import { ThroughputSummary } from "./ThroughputSummary";
import { RunModelBadge } from "./RunModelBadge";
import {
  PLANNING_BATCH_PRESETS,
  type PlanningBatchPreset,
  type PlanningQueueSummary,
} from "@/lib/wiki/planning-queue";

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
  } = useAgents();
  const [actionError, setActionError] = useState<string | null>(null);
  const [pageBudget, setPageBudget] = useState<PlanningBatchPreset>(8);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/outline/state", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as OutlineStateSnapshot;
      setState(data);
    } catch {
      // network blip — keep polling
    }
  }, []);

  // Initial state load (agents come from useAgents). setState happens inside
  // an async callback, but the React 19 lint rule still flags the await chain
  // as effect-bound state. Canonical "fetch on mount" — disable explicitly.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchState();
  }, [fetchState]);

  // Polling while non-terminal.
  useEffect(() => {
    if (!state) return;
    const stopPoll = () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
    if (isTerminalPhase(state.phase)) {
      stopPoll();
      return stopPoll;
    }
    if (pollRef.current) return stopPoll;
    pollRef.current = setInterval(fetchState, POLL_INTERVAL_MS);
    return stopPoll;
  }, [state?.phase, fetchState, state]);

  const agent = agents?.find((a) => a.id === selectedAgentId) ?? null;

  const handleStart = async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: agent.id,
        model: selectedModel || undefined,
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
  }, [agent, selectedModel, pageBudget, fetchState]);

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
    [agent, selectedModel, pageBudget, fetchState],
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
  }, [agent, selectedModel, fetchState]);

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
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, model: selectedModel || undefined, pageIds }),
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
      body: JSON.stringify({ agentId: agent.id, model: selectedModel || undefined }),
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
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, model: selectedModel || undefined, pageId }),
    });
    const result = await readActionResponse(res);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    void fetchState();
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

      {state.phase !== "idle" && state.phase !== "batching" && state.runAgent ? (
        <div className="flex items-center gap-3 border-b border-border bg-muted/10 px-6 py-2">
          <RunModelBadge runAgent={state.runAgent} />
          <span className="text-[10px] text-muted-foreground">
            Locked for this run; header changes apply to the next CLI invocation.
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

      {state.phase === "batching" && (
        <BatchProgressView
          state={state}
          agent={agent}
          onCancel={handleCancel}
          onRetry={handleRetry}
        />
      )}

      {state.phase === "summary" && (
        <SummaryView
          state={state}
          agent={agent}
          onCancel={handleCancel}
          onRetry={handleRetry}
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

function ScopedPlanSkeleton({ launch }: { launch: ScopedPlanLaunch }) {
  const isCoverage = launch.scope === "coverage";
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="flex items-center gap-3 border-b border-border bg-muted/20 px-6 py-2 text-xs">
        <Loader2
          className="size-3.5 animate-spin text-indigo-600 motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span className="font-medium">
          {isCoverage ? "Computing live Coverage…" : "Computing Area coverage…"}
        </span>
      </div>

      <div className="mx-auto w-full max-w-3xl px-8 pb-24 pt-10">
        <div className="mb-3 flex items-center gap-2">
          <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
            {isCoverage ? "Coverage plan" : "Area plan"}
          </span>
          <span className="text-xs text-muted-foreground">Preparing scope…</span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">
          {isCoverage ? "Preparing Coverage plan" : "Preparing Area plan"}
        </h1>
        <p className="mt-3 max-w-2xl text-sm text-muted-foreground">
          {isCoverage
            ? "Computing live Coverage and selecting the highest-ranked gaps for planning."
            : "Computing live Coverage and selecting this Area’s undocumented files for planning."}{" "}
          The planning workspace will appear automatically when the scope is ready.
        </p>

        <div
          className="mt-8 animate-pulse space-y-3 rounded-lg border border-border bg-muted/20 p-5 motion-reduce:animate-none"
          aria-hidden="true"
        >
          <div className="h-3 w-28 rounded bg-muted" />
          <div className="h-4 w-3/4 rounded bg-muted" />
          <div className="h-4 w-2/3 rounded bg-muted" />
          <div className="h-4 w-5/6 rounded bg-muted" />
          <div className="pt-3">
            <div className="h-2 w-full rounded-full bg-muted" />
          </div>
        </div>
      </div>
    </div>
  );
}

function ActionErrorBanner({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-red-300 bg-red-50 px-6 py-2 text-xs text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
      <AlertCircle className="size-3.5 shrink-0" />
      <span className="flex-1">{message}</span>
      <button
        onClick={onDismiss}
        className="rounded p-1 text-red-700 hover:bg-red-100 dark:text-red-300 dark:hover:bg-red-900"
      >
        ×
      </button>
    </div>
  );
}

/**
 * Coverage-scope context banner (COD-69). Shown throughout a run launched from
 * the Coverage view so the reviewer always knows this plan targets a specific,
 * server-derived set of Gap-list files rather than the whole project. This is
 * the surface COD-72 (estimated impact) and COD-73 (actual delta) build on.
 */
function CoverageScopeBanner({
  scope,
  areaTitle,
}: {
  scope: CoverageScope;
  areaTitle?: string;
}) {
  const { baseline } = scope;
  const pctDocumented =
    baseline.files === 0
      ? 0
      : Math.round((baseline.documented / baseline.files) * 100);
  const n = scope.targetFiles.length;
  return (
    <div className="flex items-center gap-2.5 border-b border-indigo-200 bg-indigo-50 px-6 py-2 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-100">
      <Gauge className="size-3.5 shrink-0" />
      <span className="font-medium">
        {areaTitle
          ? `Planning ${n} gap${n === 1 ? "" : "s"} in “${areaTitle}”`
          : `Planning the top ${n} Coverage gap${n === 1 ? "" : "s"}`}
      </span>
      <span className="text-indigo-700/80 dark:text-indigo-300/80">
        baseline: {baseline.documented} of {baseline.files} files documented (
        {pctDocumented}%)
      </span>
    </div>
  );
}

function CancelStrip({
  label,
  usage,
  onCancel,
}: {
  label: string;
  usage?: OutlineStateSnapshot["tokenUsage"];
  onCancel: () => Promise<void>;
}) {
  return (
    <div className="flex items-center gap-3 border-b border-border bg-muted/20 px-6 py-2 text-xs">
      <Loader2 className="size-3.5 animate-spin text-indigo-600" />
      <span className="font-medium">{label}</span>
      <div className="ml-auto flex items-center gap-4">
        <TokenUsageBadge usage={usage} />
        <button
          onClick={() => onCancel()}
          className="rounded-md border border-border bg-background px-2.5 py-1 hover:bg-muted"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function IdleView({
  agents,
  agent,
  setSelectedAgentId,
  model,
  setModel,
  existingPagesCount,
  queueSummary,
  pageBudget,
  setPageBudget,
  onStart,
  onDiscovery,
}: {
  agents: Agent[] | null;
  agent: Agent | null;
  setSelectedAgentId: (id: string) => void;
  model: string;
  setModel: (model: string) => void;
  existingPagesCount: number;
  queueSummary: PlanningQueueSummary | null;
  pageBudget: PlanningBatchPreset;
  setPageBudget: (preset: PlanningBatchPreset) => void;
  onStart: () => Promise<void>;
  onDiscovery: () => Promise<void>;
}) {
  const isRegen = existingPagesCount > 0;
  return (
    <div className="mx-auto flex max-w-2xl flex-1 flex-col items-center justify-center gap-6 px-8 py-16">
      <div className="rounded-full bg-primary/10 p-4">
        <Sparkles className="size-8 text-primary" />
      </div>
      <div className="text-center">
        <h1 className="text-3xl font-semibold tracking-tight">
          {isRegen ? "Plan the next batch" : "Build your initial wiki"}
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          {isRegen
            ? `CodeWiki will compute live Coverage and propose a coherent workflow slice that extends your ${existingPagesCount} existing page${existingPagesCount === 1 ? "" : "s"}. You'll review the evidence before generation.`
            : "CodeWiki will survey the codebase and propose the initial Area and Category structure. You'll review before generation."}
        </p>
      </div>

      <div className="w-full">
        <AgentModelField
          agents={agents}
          agentId={agent?.id ?? ""}
          setAgentId={setSelectedAgentId}
          availableOnly
          model={model}
          setModel={setModel}
          label="Agent and model"
        />
      </div>

      {isRegen && queueSummary && (
        <div className="w-full rounded-lg border border-border bg-muted/20 p-4">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium">Ready proposal queue</span>
            <span className="text-xs text-muted-foreground">
              {queueSummary.remainingLiveGaps} live gaps remain
            </span>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
            <QueueMetric label="ready" value={queueSummary.readyProposals} />
            <QueueMetric
              label="stale / updating"
              value={queueSummary.staleSlices + queueSummary.updatingSlices}
            />
            <QueueMetric label="Areas" value={queueSummary.areasRepresented} />
            <QueueMetric label="target gaps" value={queueSummary.targetGapsRepresented} />
          </div>
          <div className="mt-4 flex items-center justify-between gap-3 border-t border-border pt-3">
            <span className="text-xs text-muted-foreground">Review batch</span>
            <div
              className="flex rounded-md border border-border bg-background p-0.5"
              aria-label="Review batch size"
            >
              {PLANNING_BATCH_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={pageBudget === preset}
                  onClick={() => setPageBudget(preset)}
                  className={`rounded px-3 py-1 text-xs font-medium ${
                    pageBudget === preset
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <Button
        size="lg"
        onClick={() => onStart()}
        disabled={!agent}
        className="px-6 shadow-sm"
      >
        <Sparkles className="size-4" />
        {isRegen
          ? queueSummary && queueSummary.readyProposals > 0
            ? `Review up to ${pageBudget} proposals`
            : "Scout next batch"
          : "Build initial wiki"}
        <ArrowRight className="size-4" />
      </Button>

      {isRegen && (
        <TooltipProvider delay={300}>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => onDiscovery()}
                  disabled={!agent}
                  className="text-sm font-medium text-primary hover:underline disabled:opacity-50"
                >
                  Discover emerging concepts
                </button>
              }
            />
            <TooltipContent
              side="bottom"
              className="max-w-72 text-center leading-relaxed"
            >
              Looks beyond Coverage gaps for important concepts emerging from
              the code, filters out topics already documented, and sends novel
              page proposals to review.
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}

      <p className="text-[11px] text-muted-foreground">
        You&apos;ll review every proposal before any pages are generated.
      </p>
    </div>
  );
}

function QueueMetric({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div className="text-lg font-semibold tabular-nums text-foreground">{value}</div>
      <div className="text-muted-foreground">{label}</div>
    </div>
  );
}

function ErrorView({
  state,
  phaseAtError,
  onStartOver,
  onRepropose,
}: {
  state: OutlineStateSnapshot;
  phaseAtError: OutlinePhase | null;
  onStartOver: () => Promise<void>;
  onRepropose?: () => Promise<void>;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ThroughputSummary summary={state.throughputSummary} />
      <div className="mx-auto flex max-w-2xl flex-1 flex-col items-center justify-center gap-6 px-8 py-16 text-center">
      <div className="rounded-full bg-red-100 p-4 dark:bg-red-950">
        <AlertCircle className="size-8 text-red-600 dark:text-red-400" />
      </div>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Outline run failed</h1>
        {phaseAtError && (
          <p className="mt-1 text-xs text-muted-foreground">
            during phase: <code className="font-mono">{phaseAtError}</code>
          </p>
        )}
        <p className="mt-3 text-sm text-red-700 dark:text-red-300">
          {state.errorMessage ?? "Unknown error"}
        </p>
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => onStartOver()}
          className="rounded-md border border-border bg-background px-4 py-2 text-sm hover:bg-muted"
        >
          Start over
        </button>
        {onRepropose && (
          <button
            onClick={() => onRepropose()}
            className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <RefreshCw className="size-3.5" />
            Re-propose pages
          </button>
        )}
      </div>
      </div>
    </div>
  );
}

function describePriorPhase(state: OutlineStateSnapshot): OutlinePhase | null {
  if (state.batch.length > 0) return "batching";
  if (state.draftPages.length > 0) return "outlining";
  if (state.surveyMarkdown) return "surveying";
  return null;
}
