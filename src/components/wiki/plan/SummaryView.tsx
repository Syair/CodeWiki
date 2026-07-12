"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Gauge,
  ArrowRight,
  CheckCircle2,
  TriangleAlert,
  Loader2,
  Sparkles,
} from "lucide-react";
import { BatchProgressView } from "./BatchProgressView";
import type { OutlineStateSnapshot } from "./types";
import type { CoveragePlanResult } from "@/lib/wiki/coverage-result";
import type { Agent } from "../use-agents";

/**
 * The summary state reuses the batch two-pane shell (BatchProgressView). For a
 * Coverage-scoped run (COD-73) it also renders the *actual* delta panel on top:
 * a fresh, live recompute of what the generated pages really moved to
 * Documented — distinct from COD-72's pre-generation estimate.
 */
export function SummaryView(props: {
  state: OutlineStateSnapshot;
  agent: Agent | null;
  onCancel: () => Promise<void>;
  onRetry: (pageId: string) => Promise<void>;
  onStartOver: () => Promise<void>;
  onReplan?: () => Promise<void>;
}) {
  const { state, agent, onReplan, ...rest } = props;
  const batchProps = { state, agent, ...rest };
  if (!state.coverageScope) return <BatchProgressView {...batchProps} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CoveragePlanResultPanel
        state={state}
        canReplan={Boolean(agent && onReplan)}
        onReplan={onReplan}
      />
      <BatchProgressView {...batchProps} />
    </div>
  );
}

function CoveragePlanResultPanel({
  state,
  canReplan,
  onReplan,
}: {
  state: OutlineStateSnapshot;
  canReplan: boolean;
  onReplan?: () => Promise<void>;
}) {
  const [result, setResult] = useState<CoveragePlanResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Re-measure whenever the terminal composition of the batch changes — e.g.
  // after a "retry" flips a failed page to done, the delta must reflect it.
  const batchSig = state.batch.map((p) => `${p.id}:${p.status}`).join(",");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/outline/coverage-result", { cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "Couldn't measure Coverage impact.");
        setResult(null);
      } else {
        setResult((await res.json()) as CoveragePlanResult);
        setError(null);
      }
    } catch {
      setError("Couldn't measure Coverage impact.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Fetch on mount and whenever the batch's terminal composition changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, batchSig]);

  const closed = result?.closed.length ?? 0;
  const total = result?.targetTotal ?? state.coverageScope?.targetFiles.length ?? 0;
  const remaining = result?.remaining.length ?? 0;
  const delta = result ? result.after - result.before : 0;

  return (
    <div className="border-b border-border bg-indigo-50/50 px-6 py-4 dark:bg-indigo-950/20">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center gap-2 text-sm font-semibold text-indigo-900 dark:text-indigo-100">
          <Gauge className="size-4" />
          Coverage impact
          {loading && <Loader2 className="size-3.5 animate-spin text-indigo-500" />}
        </div>

        {error && (
          <p className="mt-2 text-xs text-red-700 dark:text-red-300">{error}</p>
        )}

        {result && (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <span className="flex items-center gap-1.5 text-indigo-900 dark:text-indigo-100">
                <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
                <strong className="tabular-nums">
                  {closed} of {total}
                </strong>{" "}
                target gap{total === 1 ? "" : "s"} closed
              </span>
              <span className="text-muted-foreground">
                Wiki-wide documented:{" "}
                <span className="tabular-nums text-foreground">
                  {result.before} → {result.after}
                </span>{" "}
                <span
                  className={
                    delta > 0
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-muted-foreground"
                  }
                >
                  ({delta >= 0 ? "+" : ""}
                  {delta})
                </span>
              </span>
            </div>

            {result.universeChanged && (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                The set of source files changed during this run (
                {result.baselineFiles} → {result.currentFiles} files), so the
                wiki-wide count isn&apos;t a like-for-like comparison. The
                per-target result above is measured directly and stays accurate.
              </p>
            )}

            {result.vanished.length > 0 && (
              <p className="mt-2 text-xs text-muted-foreground">
                {result.vanished.length} target file
                {result.vanished.length === 1 ? "" : "s"} left the codebase during
                the run and can no longer be documented.
              </p>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Link
                href="/wiki/coverage"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 hover:underline dark:text-indigo-300"
              >
                <ArrowRight className="size-3.5" />
                View Coverage
              </Link>
              {remaining > 0 && canReplan && (
                <button
                  onClick={() => void onReplan?.()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm hover:bg-primary/90"
                  title="Start a new plan over the gaps that remain"
                >
                  <Sparkles className="size-3.5" />
                  Plan {remaining} remaining gap{remaining === 1 ? "" : "s"}
                </button>
              )}
              {remaining > 0 && !canReplan && (
                <span className="text-xs text-muted-foreground">
                  {remaining} target gap{remaining === 1 ? "" : "s"} remain.
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
