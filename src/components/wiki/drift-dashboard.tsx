"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  RefreshCw,
  Unlink,
  XCircle,
} from "lucide-react";
// Import the severity map from the pure classify module, not the `@/lib/drift`
// barrel: the barrel re-exports repair.ts, which drags web-tree-sitter (a
// node-only module) into this client bundle. Types are erased, so the type
// imports below can stay on the barrel.
import { REF_STATUS_SEVERITY } from "@/lib/drift/classify";
import type { RefDrift, RefStatus } from "@/lib/drift/check";
import type { DriftDashboardRow } from "@/lib/wiki/freshness/drift-payload";
import {
  sameCommit,
  type TrunkBasisReading,
  type WikiFreshnessSummary,
} from "@/lib/wiki/freshness/freshness-summary";
import { formatLag } from "@/lib/wiki/freshness/lag";
import { remedyInstruction } from "@/lib/wiki/citations/placement-summary";
import {
  CHECKOUT_BEHIND_DOT,
  CHECKOUT_BEHIND_LABEL,
  MALFORMED_BADGE,
  REMEDY_STEP,
  STATE_BADGE,
  STATE_DOT,
  refLabel,
} from "./vocab";
import { pageFileLabel } from "@/lib/wiki/page/page-location";
import type { GraphHealth } from "@/lib/wiki/links/page-graph";
import type { MalformedPage } from "@/lib/wiki/render/format-health";
import {
  pageBatchRefreshClient,
  type PageBatchRefreshStart,
} from "@/lib/wiki/page/page-refresh-client";
import type { RefreshPageResult } from "@/lib/wiki/page/page-refresh";
import type { RefreshRunSnapshot } from "@/lib/wiki/freshness/refresh-run";
import { useAgents } from "./use-agents";
import { GraphHealthSection } from "./graph-health";
import { MalformedSection } from "./malformed-section";
import { FreshnessSummaryStrip } from "./freshness-summary-strip";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { AgentModelBadge } from "./agent-model-control";
import { useProcessRun } from "./use-process-run";
import { refreshFailureMessage } from "./refresh-failure";

/** Bulk-run lifecycle of one row. `idle` rows aren't part of the run. */
type RunStatus =
  | "idle"
  | "queued"
  | "running"
  | "done"
  | "review"
  | "failed";

type Props = {
  pages: DriftDashboardRow[];
  graph: GraphHealth;
  /** Pages whose files no longer parse as wiki MDX (format health). */
  malformed: MalformedPage[];
  /**
   * HEAD as the request's one Evidence placement read it (ADR-0059),
   * abbreviated to the basis label's length.
   */
  headSha: string | null;
  /** The wiki-wide summary, derived from these same rows (ADR-0041). */
  summary: WikiFreshnessSummary;
  /** The Trunk basis every Lag was counted on; null without trunk history. */
  trunk: TrunkBasisReading | null;
  /**
   * Why no Trunk basis could be counted on, in Lag's own words (`lag.ts`):
   * the one Lag Unknown every Page then reads. Null with a basis, or when
   * nothing said why.
   */
  basisFailure?: string | null;
  /**
   * The clone's one `code.root` configuration error (ADR-0059:27), for the
   * header when there is no Trunk basis to carry it: a clone of another
   * repository whose own trunk has another name has none. Null otherwise.
   */
  identityError?: string | null;
  wikiLocationBase?: string;
};

/**
 * Wiki-wide drift dashboard. The reader banner answers "is this page fresh?";
 * this view answers "where has the wiki drifted?" and lets the user refresh
 * stale pages in one pass. Bulk refresh adjudicates a few groups at once,
 * held below the shared Agent capacity whenever it has room, so other lanes
 * keep a slot (ADR-0036), and each group publishes as it lands — so several
 * rows can be "running" together, and rows finish out of order.
 * Broken pages are deliberately excluded from bulk refresh (per CONTEXT.md the
 * agent would have nothing to anchor on); they link to the page's
 * [Investigate] surface instead. So are Pages under a Checkout remedy
 * (ADR-0059): this checkout is older than their evidence, and a refresh from
 * it would capture evidence from the older tree.
 */
export function DriftDashboard({
  pages,
  graph,
  malformed,
  headSha,
  summary,
  trunk,
  basisFailure = null,
  identityError = null,
  wikiLocationBase = ".codewiki",
}: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const { agents, agentId, model, effort } = useAgents({
    profile: "maintenance",
  });
  // Reattachment, poll-failure tolerance, eviction, cancellation, and
  // terminal-once are the shared process-run client (COD-196); this view only
  // decides what a snapshot looks like and what a finished run must refresh.
  const process = useProcessRun<RefreshRunSnapshot, PageBatchRefreshStart>({
    client: pageBatchRefreshClient,
    label: "page refresh run",
    // Unlike generation, a finished batch is worth rendering on arrival: the
    // per-page results are the point of the view. `useProcessRun` still
    // withholds the terminal effect for a run adopted this way.
    attach: () => true,
    onTerminal: () => startTransition(() => router.refresh()),
  });
  const refreshRun = process.snapshot;
  const runObservedAt = process.observedAt;
  const runTransportError = process.error;
  // Bulk refresh can still spend several bounded Agent calls, so it gets an
  // explicit confirm step rather than firing on the first click.
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const runInFlight = refreshRun ? isRefreshRunInFlight(refreshRun.phase) : false;
  const running = process.running;
  const runMetrics = refreshRun?.metrics ?? null;
  const activeRunAgent = refreshRun && runInFlight
    ? {
        id: refreshRun.agent.id,
        model: refreshRun.agent.model ?? "",
        effort: refreshRun.agent.effort ?? "",
      }
    : null;
  const { state: runState, errors: runErrors } = displayStateForRun(refreshRun);

  const sorted = [...pages].sort(
    (a, b) =>
      // Loudest drift first — the canonical severity order, descending.
      REF_STATUS_SEVERITY[b.state] - REF_STATUS_SEVERITY[a.state] ||
      // Then Lag *within* the band (ADR-0041). Raw Lag rewards a Page with a
      // broad citation surface, which is signal rather than distortion —
      // citation surface is a proxy for consequence — but severity leads, so a
      // thin Module page can never outrank a Broken Flow. An Unmeasurable Lag
      // sorts last in its band rather than as zero.
      lagRank(b) - lagRank(a) ||
      a.title.localeCompare(b.title),
  );
  const counts = pages.reduce(
    (acc, p) => ((acc[p.state] += 1), acc),
    { fresh: 0, stale: 0, broken: 0, unknown: 0 } as Record<RefStatus, number>,
  );
  const stalePages = pages.filter(refreshable);

  const runBulk = async (slugs: string[]) => {
    if (running || !agentId || slugs.length === 0) return;
    await process.start({ agentId, model, effort, slugs });
  };

  const availableAgents = agents?.filter((a) => a.available) ?? [];

  return (
    // Same scroll-container reasoning as model-setup.tsx: this is the route's
    // only scrollable region, and a keyboard user needs a tab stop inside it
    // to scroll it. It happens to hold focusable rows today, so axe is quiet —
    // but a wiki with no drifted pages renders none of them.
    <div
      role="region"
      aria-label="Drift"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto max-w-4xl px-8 pb-24 pt-10">
        <div className="mb-2 flex items-center gap-2">
          <Activity className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono text-xs text-muted-foreground">
            wiki-wide freshness{measuredAt(headSha, trunk, identityError)}
          </span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Drift</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Every page checked against the current working tree, worst first.
          Stale pages can be refreshed from here; broken pages need a human
          look — their citations no longer resolve, so refresh would have
          nothing to anchor on.
        </p>

        <FreshnessSummaryStrip summary={summary} trunk={trunk} basisFailure={basisFailure} />

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {malformed.length > 0 && (
            <span
              className={`rounded-full px-2.5 py-1 text-xs font-medium ${MALFORMED_BADGE}`}
            >
              {malformed.length} malformed
            </span>
          )}
          {(["broken", "stale", "unknown", "fresh"] as const).map((s) => (
            <span
              key={s}
              className={`rounded-full px-2.5 py-1 text-xs font-medium ${STATE_BADGE[s]}`}
            >
              {counts[s]} {s}
            </span>
          ))}
          <span className="flex-1" />
          {agentId ? (
            <AgentModelBadge
              agents={agents}
              agentId={activeRunAgent?.id ?? agentId}
              model={activeRunAgent?.model ?? model}
              effort={activeRunAgent?.effort ?? effort}
              prefix={running ? "Run" : "Using"}
            />
          ) : null}
          {stalePages.length > 0 && !running && !confirmingBulk && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => setConfirmingBulk(true)}
                disabled={!agentId || availableAgents.length === 0}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="size-3" />
                Refresh {stalePages.length} stale page
                {stalePages.length === 1 ? "" : "s"}…
              </button>
            </div>
          )}
          {runInFlight && (
            <button
              onClick={() => void process.cancel()}
              disabled={refreshRun?.phase === "cancelling"}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <XCircle className="size-3" />
              {refreshRun?.phase === "cancelling" ? "Cancelling…" : "Cancel remaining"}
            </button>
          )}
        </div>

        {runTransportError ? (
          <p className="mt-4 rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-100">
            {runTransportError}
          </p>
        ) : null}

        {refreshRun ? (
          <RefreshRunProgress
            run={refreshRun}
            observedAt={runObservedAt ?? Date.parse(refreshRun.updatedAt)}
          />
        ) : null}

        {confirmingBulk && stalePages.length > 0 && !running && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-900 dark:bg-amber-950/40">
            <p className="flex items-center gap-1.5 text-sm font-medium text-amber-900 dark:text-amber-100">
              <AlertTriangle className="size-4 shrink-0" />
              Refresh {stalePages.length} stale page
              {stalePages.length === 1 ? "" : "s"}?
            </p>
            <p className="mt-1.5 text-xs text-amber-800 dark:text-amber-200/90">
              This asks the selected Agent/model for localized edits in bounded
              groups of up to three Pages, a few groups at a time. Each Page
              still applies and validates independently, and each group is
              published as soon as it finishes. Unaffected prose and hand-edits
              are preserved. An unchanged proposal stays Stale until you
              explicitly confirm Revalidation on that Page. You can cancel
              partway through; Pages already refreshed stay refreshed.
            </p>
            <AgentModelBadge
              agents={agents}
              agentId={agentId}
              model={model}
              effort={effort}
              prefix="Will use"
              className="mt-2"
            />
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => {
                  setConfirmingBulk(false);
                  runBulk(stalePages.map((p) => p.slug));
                }}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <RefreshCw className="size-3" />
                Yes, refresh {stalePages.length} page
                {stalePages.length === 1 ? "" : "s"}
              </button>
              <button
                onClick={() => setConfirmingBulk(false)}
                className="rounded-md px-3 py-1.5 text-xs text-amber-900 hover:bg-amber-100 dark:text-amber-100 dark:hover:bg-amber-900/40"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {runMetrics && !running && (
          <div className="mt-4 rounded-lg border border-border bg-muted/30 px-4 py-3">
            <p className="text-xs font-medium">Last refresh run</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {runMetrics.agentCalls} Agent call
              {runMetrics.agentCalls === 1 ? "" : "s"} · about{" "}
              {(
                runMetrics.inputTokens + runMetrics.outputTokens
              ).toLocaleString()}{" "}
              tokens ({runMetrics.inputTokens.toLocaleString()} in /{" "}
              {runMetrics.outputTokens.toLocaleString()} out) ·{" "}
              {formatElapsed(runMetrics.elapsedMs)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Avoided {runMetrics.avoidedFullRegenerations} full Page regeneration
              {runMetrics.avoidedFullRegenerations === 1 ? "" : "s"} and about{" "}
              {runMetrics.avoidedFullPageOutputTokens.toLocaleString()} full-Page
              output tokens.
            </p>
          </div>
        )}

        {agents !== null &&
          availableAgents.length === 0 &&
          (stalePages.length > 0 || malformed.length > 0) && (
            <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
              No coding agents detected on PATH — install <code>claude</code> or{" "}
              <code>codex</code> to refresh from here.
            </p>
          )}

        {/* Malformed files come first: a page that can't render at all is
            louder than any freshness state below. */}
        <MalformedSection
          malformed={malformed}
          agents={agents}
          agentId={agentId}
          model={model}
          effort={effort}
          disabled={running}
          // The trunk a reformat's Missing-evidence confirmation names.
          trunk={trunk?.trunk ?? null}
        />

        {pages.length === 0 ? (
          <p className="mt-10 text-sm text-muted-foreground">
            No pages in this project yet.
          </p>
        ) : (
          <ul className="mt-6 space-y-2">
            {sorted.map((p) => (
              <PageRow
                key={p.slug}
                page={p}
                run={runState[p.slug] ?? "idle"}
                runError={runErrors[p.slug]}
                canRegen={
                  refreshable(p) &&
                  !running &&
                  availableAgents.length > 0 &&
                  !!agentId
                }
                onRegen={() => runBulk([p.slug])}
                wikiLocationBase={wikiLocationBase}
              />
            ))}
          </ul>
        )}

        {pages.length > 0 && (
          <GraphHealthSection
            graph={graph}
            agents={agents}
            agentId={agentId}
            model={model}
            effort={effort}
          />
        )}
      </div>
    </div>
  );
}

function classifyRunResult(
  outcome: RefreshPageResult,
): {
  status: Extract<RunStatus, "done" | "review" | "failed">;
  message?: string;
} {
  if (outcome.status === "updated") return { status: "done" };
  if (outcome.status === "revalidation-required") {
    return {
      status: "review",
      message:
        outcome.summary ||
        "Agent proposed unchanged. Open the Page to confirm Revalidation.",
    };
  }
  return { status: "failed", message: refreshFailureMessage(outcome) };
}

function isRefreshRunInFlight(phase: RefreshRunSnapshot["phase"]): boolean {
  return phase === "running" || phase === "cancelling";
}

function displayStateForRun(run: RefreshRunSnapshot | null): {
  state: Record<string, RunStatus>;
  errors: Record<string, string>;
} {
  const state: Record<string, RunStatus> = {};
  const errors: Record<string, string> = {};
  for (const page of run?.pages ?? []) {
    if (page.status === "queued" || page.status === "running") {
      state[page.slug] = page.status;
      continue;
    }
    if (!page.result) {
      state[page.slug] = "failed";
      errors[page.slug] = "Refresh finished without a Page result.";
      continue;
    }
    const classified = classifyRunResult(page.result);
    state[page.slug] = classified.status;
    if (classified.message) errors[page.slug] = classified.message;
  }
  return { state, errors };
}

function RefreshRunProgress({
  run,
  observedAt,
}: {
  run: RefreshRunSnapshot;
  observedAt: number;
}) {
  const total = run.pages.length;
  const completed = run.pages.filter((page) => page.status === "done").length;
  const running = run.pages.filter((page) => page.status === "running").length;
  const queued = run.pages.filter((page) => page.status === "queued").length;
  const failed = run.pages.filter(
    (page) =>
      page.status === "done" &&
      page.result &&
      classifyRunResult(page.result).status === "failed",
  ).length;
  const percentage = total === 0 ? 0 : Math.round((completed / total) * 100);
  const elapsedMs = ageMs(run.startedAt, observedAt);
  const activityAgeMs = ageMs(run.lastActivityAt, observedAt);
  const heartbeatAgeMs = ageMs(run.heartbeatAt, observedAt);
  const inFlight = isRefreshRunInFlight(run.phase);
  const staleHeartbeat = inFlight && heartbeatAgeMs >= 30_000;
  const quiet = inFlight && !staleHeartbeat && activityAgeMs >= 10_000;
  const label =
    run.phase === "complete"
      ? "Refresh complete"
      : run.phase === "cancelled"
        ? "Refresh cancelled"
        : run.phase === "error"
          ? "Refresh failed"
          : run.phase === "cancelling"
            ? "Cancelling refresh"
            : "Refreshing pages";
  const liveness = staleHeartbeat
    ? "Heartbeat stale — the refresh may be stalled."
    : quiet
      ? "Agent calls are still running; waiting for output."
      : inFlight
        ? "Agent calls are active and reporting progress."
        : null;

  return (
    <section
      className="mt-4 rounded-lg border border-border bg-muted/20 px-4 py-3"
      aria-label="Page refresh progress"
    >
      <div className="flex flex-wrap items-center gap-3">
        {run.phase === "complete" ? (
          <CheckCircle2 className="size-4 text-emerald-600" aria-hidden="true" />
        ) : run.phase === "cancelled" || run.phase === "error" || staleHeartbeat ? (
          <AlertTriangle className="size-4 text-amber-600" aria-hidden="true" />
        ) : (
          <Loader2
            className="size-4 animate-spin text-indigo-600 motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">{label}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {completed} of {total} Pages finished · {running} running · {queued} queued
            {failed > 0 ? ` · ${failed} failed` : ""} · {formatRunDuration(elapsedMs)} elapsed
          </p>
        </div>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {completed}/{total}
        </span>
      </div>
      {total > 0 ? (
        <div
          className="mt-3 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Pages refreshed"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={completed}
        >
          <div
            className="h-full rounded-full bg-indigo-600 transition-[width] duration-500 dark:bg-indigo-400"
            style={{ width: `${percentage}%` }}
          />
        </div>
      ) : null}
      {liveness ? (
        <div className="mt-2 text-xs">
          <p
            className={
              staleHeartbeat
                ? "text-amber-800 dark:text-amber-200"
                : "text-muted-foreground"
            }
            role="status"
            aria-live="polite"
          >
            {liveness}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Last activity {formatRunAge(activityAgeMs)} ago · heartbeat{" "}
            {formatRunAge(heartbeatAgeMs)} ago
          </p>
        </div>
      ) : null}
      {run.error ? (
        <p className="mt-2 text-xs text-rose-800 dark:text-rose-200">{run.error}</p>
      ) : null}
    </section>
  );
}

function ageMs(timestamp: string, now: number): number {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Math.max(0, now - parsed) : 0;
}

function formatRunDuration(durationMs: number): string {
  const totalSeconds = Math.floor(durationMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function formatRunAge(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
}

function formatElapsed(elapsedMs: number): string {
  if (elapsedMs < 1_000) return `${elapsedMs} ms`;
  return `${(elapsedMs / 1_000).toFixed(1)} s`;
}

/**
 * Which commits the numbers below were measured at. Drift reads the working
 * tree at HEAD; Lag counts the Trunk basis's history up to its tip (ADR-0059).
 * On a feature branch those are different commits, and naming only HEAD would
 * claim Lag was measured somewhere it was not, so both are named when they
 * differ. In a clone of another repository (`code.root`, ADR-0059:27) the
 * one configuration error takes the basis label's place, with or without a
 * basis to name.
 */
function measuredAt(
  headSha: string | null,
  trunk: TrunkBasisReading | null,
  identityError: string | null,
): string {
  const error = trunk?.identityError ?? identityError;
  if (error) return `${headSha ? ` at HEAD ${headSha}` : ""} · ${error}`;
  if (!trunk) return headSha ? ` at HEAD ${headSha}` : "";
  // The basis label, `<ref>@<sha>`, exactly as the strip below and every
  // other figure counted on the basis print it, so one commit is never named
  // two ways on one screen.
  if (!headSha) return ` · Lag at ${trunk.label}`;
  if (sameCommit(trunk.tip, headSha)) return ` at ${trunk.label} (HEAD)`;
  return ` · drift at HEAD ${headSha} · Lag at ${trunk.label}`;
}

/**
 * Whether a row may be refreshed from here: Stale, under no Checkout remedy,
 * and read in a clone that passed the wiki's `code.root` check: exactly the
 * Stale set this list always offered, minus the Pages whose every stamp
 * Publication would refuse (ADR-0059; ADR-0059:27). Not "the verdict permits
 * refresh": a Fresh or drift-unknown verdict permits it too, which would
 * widen the set rather than narrow it.
 */
function refreshable(page: DriftDashboardRow): boolean {
  return (
    page.state === "stale" && page.verdict.remedy === null && !page.verdict.wrongRepository
  );
}

/** Lag as a sort key; an unmeasurable one is -1, never 0 (ADR-0041). */
function lagRank(row: DriftDashboardRow): number {
  return row.verdict.lag.kind === "known" ? row.verdict.lag.commits : -1;
}

function PageRow({
  page,
  run,
  runError,
  canRegen,
  onRegen,
  wikiLocationBase,
}: {
  page: DriftDashboardRow;
  run: RunStatus;
  runError: string | undefined;
  canRegen: boolean;
  onRegen: () => void;
  wikiLocationBase: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const drifted = page.refs.filter((r) => r.status !== "fresh");
  // A Checkout-behind Reference was never compared, so it is no changed
  // reference: it is listed apart, as the banner lists it (ADR-0059).
  const compared = drifted.filter((r) => !r.notCompared);
  const behind = drifted.filter((r) => r.notCompared);
  const remedy = page.verdict.remedy;
  // The one wording of the remedy, the sentence the verdict's reason ends
  // with, so the row shows it without inventing one of its own.
  const instruction = remedy ? remedyInstruction(remedy, page.placement?.trunk ?? null) : null;
  const expandable = drifted.length > 0 || instruction !== null;

  return (
    <li className="rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className={`size-2 shrink-0 rounded-full ${STATE_DOT[page.state]}`}
        />
        <div className="min-w-0 flex-1">
          <Link
            href={pageUrl(page)}
            className="text-sm font-medium hover:underline"
          >
            {page.title}
          </Link>
          <p className="font-mono text-[11px] text-muted-foreground">
            {pageFileLabel(page.slug, wikiLocationBase)}
            {page.generated_at_sha && (
              <> · generated at {page.generated_at_sha}</>
            )}
          </p>
        </div>

        {/* Lag, always with its span: a bare commit count is uninterpretable
            across repositories of different velocity (ADR-0041). The verdict's
            reason is the tooltip, so this surface invents no wording. */}
        <span
          className="shrink-0 text-[11px] text-muted-foreground"
          title={page.verdict.reason}
        >
          {formatLag(page.verdict.lag)}
        </span>

        <RunIndicator run={run} />

        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATE_BADGE[page.state]}`}
        >
          {page.state}
        </span>

        {/* Under a Checkout remedy the row names it in place of Refresh. The
            verdict's reason, which ends with the remedy's instruction, is its
            tooltip; the instruction itself is read out with the chip and
            shown when the row is expanded, so no reader depends on a hover.
            Fetch-then-confirm names where it ends: a human confirms from the
            Page, since this list sends no Missing-evidence confirmation. */}
        {remedy && (
          <span
            className="max-w-full rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground"
            title={page.verdict.reason}
          >
            {REMEDY_STEP[remedy]}
            <span className="sr-only">: {instruction}</span>
          </span>
        )}
        {refreshable(page) && run !== "running" && run !== "queued" && (
          <button
            onClick={onRegen}
            disabled={!canRegen}
            className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className="size-3" />
            Refresh
          </button>
        )}
        {page.state === "broken" && (
          <Link
            href={pageUrl(page)}
            className="flex items-center gap-1.5 rounded-md border border-rose-300 px-2.5 py-1 text-xs font-medium text-rose-800 transition-colors hover:bg-rose-50 dark:border-rose-800 dark:text-rose-200 dark:hover:bg-rose-950/40"
          >
            <Unlink className="size-3" />
            Investigate
          </Link>
        )}

        {expandable && (
          <button
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {drifted.length > 0
              ? `${drifted.length} reference${drifted.length === 1 ? "" : "s"}`
              : "Details"}
            <ChevronDown
              aria-hidden="true"
              className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </button>
        )}
      </div>

      {runError && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          {runError}
        </p>
      )}

      {expanded && expandable && (
        <div className="mt-3 space-y-3 rounded-md border border-border bg-muted/40 p-3">
          {instruction && <p className="text-xs text-foreground">{instruction}</p>}
          {compared.length > 0 && (
            <RefList
              label="Changed references"
              refs={compared}
              dotFor={(r) => STATE_DOT[r.status]}
            />
          )}
          {behind.length > 0 && (
            <RefList
              label={CHECKOUT_BEHIND_LABEL}
              hint="not compared: this checkout's working tree predates their evidence"
              refs={behind}
              dotFor={() => CHECKOUT_BEHIND_DOT}
            />
          )}
        </div>
      )}
    </li>
  );
}

/** One labelled group of a row's non-fresh References. */
function RefList({
  label,
  hint,
  refs,
  dotFor,
}: {
  label: string;
  hint?: string;
  refs: RefDrift[];
  dotFor: (ref: RefDrift) => string;
}) {
  return (
    <div>
      <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label} ({refs.length})
        {hint && <span className="font-normal normal-case tracking-normal"> — {hint}</span>}
      </p>
      <ul className="space-y-1.5">
        {refs.map((r, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${dotFor(r)}`} />
            <div className="min-w-0">
              <p className="truncate font-mono text-xs" title={refLabel(r.ref)}>
                {refLabel(r.ref)}
              </p>
              <p className="text-[11px] text-muted-foreground">{r.reason}</p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RunIndicator({ run }: { run: RunStatus }) {
  switch (run) {
    case "queued":
      return (
        <span className="text-[11px] text-muted-foreground">queued</span>
      );
    case "running":
      return (
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          refreshing…
        </span>
      );
    case "done":
      return (
        <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
      );
    case "review":
      return (
        <span className="text-[11px] font-medium text-blue-700 dark:text-blue-300">
          review unchanged
        </span>
      );
    case "failed":
      return <XCircle className="size-4 text-rose-600 dark:text-rose-400" />;
    default:
      return null;
  }
}
