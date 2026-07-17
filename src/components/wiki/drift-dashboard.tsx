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
import { WIKI_DIR, pageFileLabel } from "@/lib/wiki/page-location";
import type { GraphHealth } from "@/lib/wiki/page-graph";
import type { MalformedPage } from "@/lib/wiki/format-health";
import { runGeneration } from "@/lib/wiki/gen-events";
import { useAgents } from "./use-agents";
import { GraphHealthSection } from "./graph-health";
import { MalformedSection } from "./malformed-section";
import { pageUrl } from "@/lib/wiki/page-url";
import { AgentModelBadge } from "./agent-model-control";

/** Bulk-run lifecycle of one row. `idle` rows aren't part of the run. */
type RunStatus = "idle" | "queued" | "running" | "done" | "failed";

type Props = {
  pages: PageDriftDetail[];
  graph: GraphHealth;
  /** Pages whose files no longer parse as wiki MDX (format health). */
  malformed: MalformedPage[];
  headSha: string | null;
};

/**
 * Wiki-wide drift dashboard. The reader banner answers "is this page fresh?";
 * this view answers "where has the wiki drifted?" and lets the user clear all
 * stale pages in one pass. Bulk regeneration runs sequentially — each run
 * spawns an agent CLI, and one agent at a time keeps the machine usable.
 * Broken pages are deliberately excluded from bulk regen (per CONTEXT.md the
 * agent would have nothing to anchor on); they link to the page's
 * [Investigate] surface instead.
 */
export function DriftDashboard({ pages, graph, malformed, headSha }: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const { agents, agentId, model } = useAgents();
  const [runState, setRunState] = useState<Record<string, RunStatus>>({});
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [activeRunAgent, setActiveRunAgent] = useState<{
    id: string;
    model: string;
  } | null>(null);
  // Bulk regen spawns an agent per page and overwrites each file on disk, so
  // it gets an explicit confirm step rather than firing on the first click.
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

  /** Stream one regen to completion; resolves true when the page was rewritten. */
  const regenerateOne = async (
    slug: string,
    runAgent: { id: string; model: string },
  ): Promise<boolean> => {
    const abort = new AbortController();
    cancelRef.current.abort = abort;
    setRunState((s) => ({ ...s, [slug]: "running" }));
    try {
      const outcome = await runGeneration(
        { agentId: runAgent.id, model: runAgent.model, overwriteSlug: slug },
        { signal: abort.signal },
      );
      if (!outcome.ok && !outcome.cancelled) {
        setRunErrors((e) => ({ ...e, [slug]: outcome.message }));
      }
      return outcome.ok;
    } finally {
      cancelRef.current.abort = null;
    }
  };

  const runBulk = async (slugs: string[]) => {
    if (running || !agentId || slugs.length === 0) return;
    const runAgent = { id: agentId, model };
    setActiveRunAgent(runAgent);
    setRunning(true);
    cancelRef.current.cancelled = false;
    setRunErrors({});
    setRunState(Object.fromEntries(slugs.map((s) => [s, "queued" as const])));
    for (const slug of slugs) {
      if (cancelRef.current.cancelled) {
        setRunState((s) => (s[slug] === "queued" ? { ...s, [slug]: "idle" } : s));
        continue;
      }
      const ok = await regenerateOne(slug, runAgent);
      setRunState((s) => ({ ...s, [slug]: ok ? "done" : "failed" }));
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
          Stale pages can be regenerated from here; broken pages need a human
          look — their citations no longer resolve, so regeneration would have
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
                Regenerate {stalePages.length} stale page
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
              Regenerate {stalePages.length} stale page
              {stalePages.length === 1 ? "" : "s"}?
            </p>
            <p className="mt-1.5 text-xs text-amber-800 dark:text-amber-200/90">
              This runs the selected Agent/model on each page in turn — one
              Agent at a time — and overwrites every{" "}
              <code className="font-mono">{WIKI_DIR}{"/*.mdx"}</code> in place. Any
              hand-edits to those pages will be lost. You can cancel partway
              through; pages already rewritten stay rewritten.
            </p>
            <AgentModelBadge
              agents={agents}
              agentId={agentId}
              model={model}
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
                Yes, regenerate {stalePages.length} page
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

        {agents !== null &&
          availableAgents.length === 0 &&
          (stalePages.length > 0 || malformed.length > 0) && (
            <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
              No coding agents detected on PATH — install <code>claude</code> or{" "}
              <code>codex</code> to regenerate from here.
            </p>
          )}

        {/* Malformed files come first: a page that can't render at all is
            louder than any freshness state below. */}
        <MalformedSection
          malformed={malformed}
          agents={agents}
          agentId={agentId}
          model={model}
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
          />
        )}
      </div>
    </div>
  );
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
            Regenerate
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
          regenerating…
        </span>
      );
    case "done":
      return (
        <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
      );
    case "failed":
      return <XCircle className="size-4 text-rose-600 dark:text-rose-400" />;
    default:
      return null;
  }
}
