"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Gauge,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type { CoverageScope, OutlinePhase, OutlineStateSnapshot } from "./types";
import type { Agent } from "../use-agents";
import { AgentModelField } from "../agent-model-control";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { TokenUsageBadge } from "./TokenUsageBadge";
import { ThroughputSummary } from "./ThroughputSummary";
import {
  PLANNING_BATCH_PRESETS,
  type PlanningBatchPreset,
  type PlanningQueueSummary,
} from "@/lib/wiki/planning-queue";
import type { PlanningResidueReport } from "@/lib/wiki/planning-residue";
import type { ScopedPlanLaunch } from "./PlanShell";

export function ScopedPlanSkeleton({ launch }: { launch: ScopedPlanLaunch }) {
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

export function ActionErrorBanner({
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
export function CoverageScopeBanner({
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

export function CancelStrip({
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

type ResidueLoadState = "idle" | "loading" | "ready" | "error";

const residueReasonLabels: Record<PlanningResidueReport["items"][number]["reason"], string> = {
  "hidden-by-decision": "Hidden by Planning decision",
  exhausted: "Exhausted at current evidence",
  "awaiting-planning": "Awaiting Planning",
};

export function ResidueReportPanel() {
  const [open, setOpen] = useState(false);
  const [loadState, setLoadState] = useState<ResidueLoadState>("idle");
  const [report, setReport] = useState<PlanningResidueReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closeReport = () => {
    setOpen(false);
    triggerRef.current?.focus();
    queueMicrotask(() => triggerRef.current?.focus());
  };

  const toggleReport = () => {
    if (open) {
      closeReport();
      return;
    }
    setLoadState("loading");
    setReport(null);
    setError(null);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetch("/api/outline/residue", { cache: "no-store" })
      .then(async (response) => {
        const payload: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const message =
            typeof payload === "object" &&
            payload !== null &&
            "error" in payload &&
            typeof payload.error === "string"
              ? payload.error
              : "Couldn’t load the Coverage residue report.";
          throw new Error(message);
        }
        if (!payload || typeof payload !== "object" || !("items" in payload)) {
          throw new Error("Couldn’t load the Coverage residue report.");
        }
        if (cancelled) return;
        setReport(payload as PlanningResidueReport);
        setLoadState("ready");
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : "Couldn’t load the Coverage residue report.");
        setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        id="coverage-residue-trigger"
        type="button"
        aria-expanded={open}
        aria-controls="coverage-residue-panel"
        onClick={toggleReport}
        className="text-sm font-medium text-primary hover:underline"
      >
        Why isn&apos;t Coverage 100%?
      </button>

      {open && (
        <div
          id="coverage-residue-panel"
          role="region"
          aria-labelledby="coverage-residue-title"
          className="w-full rounded-lg border border-border bg-background p-5 text-left shadow-sm"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 id="coverage-residue-title" className="text-base font-semibold">
                Why isn&apos;t Coverage 100%?
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Live reasons for every current non-Documented file. This report is never saved.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close Coverage residue report"
              onClick={closeReport}
              className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>

          {loadState === "loading" && (
            <div role="status" aria-live="polite" className="mt-5 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              Loading live residue…
            </div>
          )}

          {loadState === "error" && (
            <div role="alert" className="mt-5 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
              {error}
            </div>
          )}

          {loadState === "ready" && report && (
            <>
              <div className="mt-5 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <ResidueMetric label="non-Documented" value={report.coverage.nonDocumented} />
                <ResidueMetric label="hidden by decision" value={report.counts["hidden-by-decision"]} />
                <ResidueMetric label="exhausted" value={report.counts.exhausted} />
                <ResidueMetric label="awaiting Planning" value={report.counts["awaiting-planning"]} />
              </div>
              <div className="mt-5 max-h-80 overflow-y-auto rounded-md border border-border" aria-label="Coverage residue files">
                {report.items.length === 0 ? (
                  <p className="p-4 text-sm text-muted-foreground">Coverage is currently complete.</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {report.items.map((item) => (
                      <li key={item.path} className="flex items-start justify-between gap-4 px-4 py-3 text-sm">
                        <code className="min-w-0 break-all text-xs">{item.path}</code>
                        <span className="shrink-0 text-right text-xs text-muted-foreground">
                          {residueReasonLabels[item.reason]}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

function ResidueMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md bg-muted/30 px-3 py-2">
      <div className="text-lg font-semibold tabular-nums text-foreground">{value}</div>
      <div className="text-muted-foreground">{label}</div>
    </div>
  );
}

export function IdleView({
  agents,
  agent,
  setSelectedAgentId,
  model,
  setModel,
  effort,
  setEffort,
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
  effort: string;
  setEffort: (effort: string) => void;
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
          effort={effort}
          setEffort={setEffort}
          label="Planning & survey profile"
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
          <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-5">
            <QueueMetric label="ready" value={queueSummary.readyProposals} />
            <QueueMetric
              label="stale / updating"
              value={queueSummary.staleSlices + queueSummary.updatingSlices}
            />
            <QueueMetric label="Areas" value={queueSummary.areasRepresented} />
            <QueueMetric label="target gaps" value={queueSummary.targetGapsRepresented} />
            <QueueMetric label="exhausted" value={queueSummary.exhaustedSlices} />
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

      {isRegen && <ResidueReportPanel />}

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

export function ErrorView({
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
