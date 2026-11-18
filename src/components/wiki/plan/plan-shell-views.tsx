"use client";

import {
  AlertCircle,
  ArrowRight,
  Gauge,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { AgentChoice } from "../use-agents";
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
import { PLANNING_BATCH_PRESETS, type PlanningBatchPreset } from "@/lib/wiki/planning/planning-contract";
import type { PlanningQueueSummary } from "@/lib/wiki/planning/planning-queue";
import type { CoverageScope, OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";
import type { OutlinePhase } from "@/lib/wiki/planning/outline-phase";
import type { ScopedPlanIntent } from "@/lib/wiki/page/page-url";
import type { FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { MapGenerationPanel } from "@/components/wiki/feature-map/map-generation-panel";

export function ScopedPlanSkeleton({ launch }: { launch: ScopedPlanIntent }) {
  const isCoverage = launch.kind === "coverage";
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
 * server-derived set of Gap-list files rather than the whole project.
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

export function IdleView({
  choice,
  existingPagesCount,
  queueSummary,
  featureMap,
  pageBudget,
  setPageBudget,
  onStart,
  onDiscovery,
}: {
  /** The Planning & survey profile. */
  choice: AgentChoice;
  existingPagesCount: number;
  queueSummary: PlanningQueueSummary | null;
  /** How the Feature map file reads. Absent: the Feature map step is not shown. */
  featureMap?: FeatureMapLoad["status"];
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
          choice={choice}
          availableOnly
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
        disabled={!choice.canRun}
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
                  disabled={!choice.canRun}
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

      {/* The Feature map has its own step, apart from the Pages: bootstrap on a
          wiki with no Pages, Discovery's Feature map target on one that has
          them. A map that cannot be read is left to the Feature map page,
          which says what is wrong with the file. */}
      {(featureMap === "missing" || featureMap === "ok") && (
        <div className="w-full">
          <MapGenerationPanel
            trigger={isRegen ? "discovery" : "bootstrap"}
            hasMap={featureMap === "ok"}
          />
        </div>
      )}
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
      <ThroughputSummary
        summary={state.throughputSummary}
        history={state.runHistory}
      />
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
        <AgentLogTail state={state} phaseAtError={phaseAtError} />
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

/** How many trailing log lines the error screen shows before "see the terminal". */
const ERROR_LOG_LINES = 12;

/**
 * The tail of the Agent stream for the phase that failed.
 *
 * A failing Agent usually says why — a provider 529, an exhausted quota, a
 * refused model — and the run's error message carries only the summary. The log
 * is captured per phase; without this tail a 529 Overloaded reaches the user as
 * "exited with code 1".
 */
function AgentLogTail({
  state,
  phaseAtError,
}: {
  state: OutlineStateSnapshot;
  phaseAtError: OutlinePhase | null;
}) {
  const log =
    phaseAtError === "categorizing"
      ? state.categoryStdout
      : phaseAtError === "surveying" || phaseAtError === "outlining"
        ? state.outlineStdout
        : "";
  const lines = (log ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  return (
    <details className="mt-4 text-left">
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
        Agent output ({phaseAtError})
      </summary>
      <pre className="mt-2 max-h-64 w-full overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground/80">
        {lines.slice(-ERROR_LOG_LINES).join("\n")}
      </pre>
    </details>
  );
}
