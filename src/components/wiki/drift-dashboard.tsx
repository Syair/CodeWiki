"use client";

import { useRef, useState, useTransition } from "react";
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
import type { PageDriftDetail, RefDrift, RefStatus } from "@/lib/drift";
import { MALFORMED_BADGE, STATE_BADGE, STATE_DOT, refLabel } from "./vocab";
import { pageFileLabel } from "@/lib/wiki/page-location";
import type { GraphHealth } from "@/lib/wiki/page-graph";
import type { MalformedPage } from "@/lib/wiki/format-health";
import { runPageBatchRefresh } from "@/lib/wiki/page-refresh-client";
import type {
  RefreshPageResult,
  RefreshRunMetrics,
} from "@/lib/wiki/page-refresh";
import { useAgents } from "./use-agents";
import { GraphHealthSection } from "./graph-health";
import { MalformedSection } from "./malformed-section";
import { pageUrl } from "@/lib/wiki/page-url";
import { AgentModelBadge } from "./agent-model-control";

/** Bulk-run lifecycle of one row. `idle` rows aren't part of the run. */
type RunStatus =
  | "idle"
  | "queued"
  | "running"
  | "done"
  | "review"
  | "failed";

type Props = {
  pages: PageDriftDetail[];
  graph: GraphHealth;
  /** Pages whose files no longer parse as wiki MDX (format health). */
  malformed: MalformedPage[];
  headSha: string | null;
};

/**
 * Wiki-wide drift dashboard. The reader banner answers "is this page fresh?";
 * this view answers "where has the wiki drifted?" and lets the user refresh
 * stale pages in one pass. Bulk refresh runs sequentially — each run
 * spawns an agent CLI, and one agent at a time keeps the machine usable.
 * Broken pages are deliberately excluded from bulk refresh (per CONTEXT.md the
 * agent would have nothing to anchor on); they link to the page's
 * [Investigate] surface instead.
 */
export function DriftDashboard({ pages, graph, malformed, headSha }: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const { agents, agentId, model, effort } = useAgents({
    profile: "maintenance",
  });
  const [runState, setRunState] = useState<Record<string, RunStatus>>({});
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [runMetrics, setRunMetrics] = useState<RefreshRunMetrics | null>(null);
  const [activeRunAgent, setActiveRunAgent] = useState<{
    id: string;
    model: string;
    effort: string;
  } | null>(null);
  // Bulk refresh can still spend several bounded Agent calls, so it gets an
  // explicit confirm step rather than firing on the first click.
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const cancelRef = useRef<{ cancelled: boolean; abort: AbortController | null }>(
    { cancelled: false, abort: null },
  );

  const sorted = [...pages].sort(
    (a, b) =>
      // Loudest drift first — the canonical severity order, descending.
      REF_STATUS_SEVERITY[b.state] - REF_STATUS_SEVERITY[a.state] ||
      a.title.localeCompare(b.title),
  );
  const counts = pages.reduce(
    (acc, p) => ((acc[p.state] += 1), acc),
    { fresh: 0, stale: 0, broken: 0, unknown: 0 } as Record<RefStatus, number>,
  );
  const stalePages = pages.filter((p) => p.state === "stale");

  const runBulk = async (slugs: string[]) => {
    if (running || !agentId || slugs.length === 0) return;
    const runAgent = { id: agentId, model, effort };
    setActiveRunAgent(runAgent);
    setRunning(true);
    cancelRef.current.cancelled = false;
    setRunMetrics(null);
    setRunErrors({});
    setRunState(Object.fromEntries(slugs.map((s) => [s, "running" as const])));
    const abort = new AbortController();
    cancelRef.current.abort = abort;
    const outcome = await runPageBatchRefresh(
      {
        agentId: runAgent.id,
        model: runAgent.model,
        effort: runAgent.effort,
        slugs,
      },
      abort.signal,
    );
    cancelRef.current.abort = null;
    if ("status" in outcome) {
      setRunState(
        Object.fromEntries(slugs.map((slug) => [slug, "failed" as const])),
      );
      setRunErrors(
        Object.fromEntries(slugs.map((slug) => [slug, outcome.message])),
      );
    } else {
      const nextState: Record<string, RunStatus> = {};
      const nextErrors: Record<string, string> = {};
      for (const page of outcome.pages) {
        const classified = classifyRunResult(page.result);
        nextState[page.slug] = classified.status;
        if (classified.message) nextErrors[page.slug] = classified.message;
      }
      setRunState(nextState);
      setRunErrors(nextErrors);
      setRunMetrics(outcome.metrics);
    }
    setRunning(false);
    setActiveRunAgent(null);
    startTransition(() => {
      router.refresh();
    });
  };

  const cancelRun = () => {
    cancelRef.current.cancelled = true;
    cancelRef.current.abort?.abort();
  };

  const availableAgents = agents?.filter((a) => a.available) ?? [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-8 pb-24 pt-10">
        <div className="mb-2 flex items-center gap-2">
          <Activity className="size-4 text-muted-foreground" />
          <span className="font-mono text-xs text-muted-foreground">
            wiki-wide freshness
            {headSha && (
              <>
                {" "}
                at HEAD <span className="font-mono">{headSha}</span>
              </>
            )}
          </span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Drift</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Every page checked against the current working tree, worst first.
          Stale pages can be refreshed from here; broken pages need a human
          look — their citations no longer resolve, so refresh would have
          nothing to anchor on.
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-2">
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
          {running && (
            <button
              onClick={cancelRun}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XCircle className="size-3" />
              Cancel remaining
            </button>
          )}
        </div>

        {confirmingBulk && stalePages.length > 0 && !running && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-900 dark:bg-amber-950/40">
            <p className="flex items-center gap-1.5 text-sm font-medium text-amber-900 dark:text-amber-100">
              <AlertTriangle className="size-4 shrink-0" />
              Refresh {stalePages.length} stale page
              {stalePages.length === 1 ? "" : "s"}?
            </p>
            <p className="mt-1.5 text-xs text-amber-800 dark:text-amber-200/90">
              This asks the selected Agent/model for localized edits in bounded
              groups of up to three Pages. Each Page still applies and validates
              independently. Unaffected prose and hand-edits are preserved.
              An unchanged proposal stays Stale until you explicitly confirm
              Revalidation on that Page. You can cancel partway through.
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
                  p.state === "stale" &&
                  !running &&
                  availableAgents.length > 0 &&
                  !!agentId
                }
                onRegen={() => runBulk([p.slug])}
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
  const message =
    outcome.status === "conflict"
      ? outcome.message
      : outcome.status === "needs-full-repair" ||
          outcome.status === "invalid"
        ? outcome.errors.join("; ")
        : outcome.status === "busy"
          ? "Another wiki write is in progress."
          : outcome.status === "cancelled"
            ? "Cancelled"
            : `Page "${outcome.slug}" was not found.`;
  return { status: "failed", message };
}

function formatElapsed(elapsedMs: number): string {
  if (elapsedMs < 1_000) return `${elapsedMs} ms`;
  return `${(elapsedMs / 1_000).toFixed(1)} s`;
}

function PageRow({
  page,
  run,
  runError,
  canRegen,
  onRegen,
}: {
  page: PageDriftDetail;
  run: RunStatus;
  runError: string | undefined;
  canRegen: boolean;
  onRegen: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const drifted = page.refs.filter((r) => r.status !== "fresh");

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
            {pageFileLabel(page.slug)}
            {page.generated_at_sha && (
              <> · generated at {page.generated_at_sha}</>
            )}
          </p>
        </div>

        <RunIndicator run={run} />

        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATE_BADGE[page.state]}`}
        >
          {page.state}
        </span>

        {page.state === "stale" && run !== "running" && run !== "queued" && (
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

        {drifted.length > 0 && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {drifted.length} reference{drifted.length === 1 ? "" : "s"}
            <ChevronDown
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

      {expanded && drifted.length > 0 && (
        <div className="mt-3 rounded-md border border-border bg-muted/40 p-3">
          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Changed references ({drifted.length})
          </p>
          <ul className="space-y-1.5">
            {drifted.map((r: RefDrift, i: number) => (
              <li key={i} className="flex items-start gap-2">
                <span
                  className={`mt-1.5 size-1.5 shrink-0 rounded-full ${STATE_DOT[r.status]}`}
                />
                <div className="min-w-0">
                  <p
                    className="truncate font-mono text-xs"
                    title={refLabel(r.ref)}
                  >
                    {refLabel(r.ref)}
                  </p>
                  <p className="text-[11px] text-muted-foreground">{r.reason}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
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
