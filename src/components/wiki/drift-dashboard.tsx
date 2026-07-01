"use client";

import { useEffect, useRef, useState, useTransition } from "react";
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
import type { PageDriftDetail, RefDrift, RefStatus } from "@/lib/drift";
import type { GraphHealth } from "@/lib/wiki/page-graph";
import type { Reference } from "@/lib/wiki/schema";
import { GraphHealthSection } from "./graph-health";

type Agent = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
};

/** Bulk-run lifecycle of one row. `idle` rows aren't part of the run. */
type RunStatus = "idle" | "queued" | "running" | "done" | "failed";

type Props = {
  pages: PageDriftDetail[];
  graph: GraphHealth;
  headSha: string | null;
};

const STATE_ORDER: Record<RefStatus, number> = {
  broken: 0,
  stale: 1,
  unknown: 2,
  fresh: 3,
};

const STATE_DOT: Record<RefStatus, string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/40",
};

const STATE_BADGE: Record<RefStatus, string> = {
  fresh:
    "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  stale: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  broken: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  unknown: "bg-muted text-muted-foreground",
};

function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path} # ${ref.symbol}`;
  if (ref.kind === "lines")
    return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

/**
 * Wiki-wide drift dashboard. The reader banner answers "is this page fresh?";
 * this view answers "where has the wiki drifted?" and lets the user clear all
 * stale pages in one pass. Bulk regeneration runs sequentially — each run
 * spawns an agent CLI, and one agent at a time keeps the machine usable.
 * Broken pages are deliberately excluded from bulk regen (per CONTEXT.md the
 * agent would have nothing to anchor on); they link to the page's
 * [Investigate] surface instead.
 */
export function DriftDashboard({ pages, graph, headSha }: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState("");
  const [runState, setRunState] = useState<Record<string, RunStatus>>({});
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  // Bulk regen spawns an agent per page and overwrites each file on disk, so
  // it gets an explicit confirm step rather than firing on the first click.
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const cancelRef = useRef<{ cancelled: boolean; abort: AbortController | null }>(
    { cancelled: false, abort: null },
  );

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ agents: Agent[] }>)
      .then((d) => {
        if (cancelled) return;
        setAgents(d.agents);
        const first = d.agents.find((a) => a.available);
        if (first) setAgentId(first.id);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const sorted = [...pages].sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      a.title.localeCompare(b.title),
  );
  const counts = pages.reduce(
    (acc, p) => ((acc[p.state] += 1), acc),
    { fresh: 0, stale: 0, broken: 0, unknown: 0 } as Record<RefStatus, number>,
  );
  const stalePages = pages.filter((p) => p.state === "stale");

  /** Stream one regen to completion; resolves true when the page was rewritten. */
  const regenerateOne = async (slug: string): Promise<boolean> => {
    const abort = new AbortController();
    cancelRef.current.abort = abort;
    setRunState((s) => ({ ...s, [slug]: "running" }));
    try {
      const res = await fetch("/api/generate/page", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId, overwriteSlug: slug }),
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const message = res.ok ? "Server returned no body" : await res.text();
        setRunErrors((e) => ({ ...e, [slug]: message }));
        return false;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let succeeded = false;
      let failure: string | null = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line) as {
              kind: string;
              message?: string;
              errors?: string[];
              phase?: string;
            };
            if (event.kind === "done") succeeded = true;
            if (event.kind === "error") {
              failure =
                event.message ||
                event.errors?.join("; ") ||
                `Failed in phase ${event.phase}`;
            }
          } catch {
            // skip malformed frames
          }
        }
      }
      if (!succeeded && failure) {
        setRunErrors((e) => ({ ...e, [slug]: failure }));
      }
      return succeeded;
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setRunErrors((e) => ({
          ...e,
          [slug]: err instanceof Error ? err.message : String(err),
        }));
      }
      return false;
    } finally {
      cancelRef.current.abort = null;
    }
  };

  const runBulk = async (slugs: string[]) => {
    if (running || !agentId || slugs.length === 0) return;
    setRunning(true);
    cancelRef.current.cancelled = false;
    setRunErrors({});
    setRunState(Object.fromEntries(slugs.map((s) => [s, "queued" as const])));
    for (const slug of slugs) {
      if (cancelRef.current.cancelled) {
        setRunState((s) => (s[slug] === "queued" ? { ...s, [slug]: "idle" } : s));
        continue;
      }
      const ok = await regenerateOne(slug);
      setRunState((s) => ({ ...s, [slug]: ok ? "done" : "failed" }));
    }
    setRunning(false);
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
          {(["broken", "stale", "unknown", "fresh"] as const).map((s) => (
            <span
              key={s}
              className={`rounded-full px-2.5 py-1 text-xs font-medium ${STATE_BADGE[s]}`}
            >
              {counts[s]} {s}
            </span>
          ))}
          <span className="flex-1" />
          {stalePages.length > 0 && !running && !confirmingBulk && (
            <div className="flex items-center gap-2">
              {availableAgents.length > 1 && (
                <select
                  value={agentId}
                  onChange={(e) => setAgentId(e.target.value)}
                  className="rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                >
                  {availableAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              )}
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
              This runs{" "}
              <span className="font-medium">
                {availableAgents.find((a) => a.id === agentId)?.name ?? agentId}
              </span>{" "}
              on each page in turn — one agent at a time — and overwrites every{" "}
              <code className="font-mono">.codewiki/*.mdx</code> in place. Any
              hand-edits to those pages will be lost. You can cancel partway
              through; pages already rewritten stay rewritten.
            </p>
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

        {agents !== null && availableAgents.length === 0 && stalePages.length > 0 && (
          <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            No coding agents detected on PATH — install <code>claude</code> or{" "}
            <code>codex</code> to regenerate from here.
          </p>
        )}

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
          <GraphHealthSection graph={graph} agents={agents} agentId={agentId} />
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
            href={`/wiki/${page.slug}`}
            className="text-sm font-medium hover:underline"
          >
            {page.title}
          </Link>
          <p className="font-mono text-[11px] text-muted-foreground">
            .codewiki/{page.slug}.mdx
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
            href={`/wiki/${page.slug}`}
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
