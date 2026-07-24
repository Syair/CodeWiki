"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Combine,
  GitMerge,
  FolderTree,
  Loader2,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
} from "lucide-react";
import type {
  ConsolidationStatus,
  EnrichedMerge,
  EnrichedProposal,
  EnrichedReparent,
} from "@/lib/wiki/consolidate";
import type { ApplyResults } from "@/lib/wiki/consolidate-apply";
import { readActionResponse } from "@/lib/http/action-result";

/**
 * Consolidation review surface (ADR-0015). Shows the proposal an agent/heuristic
 * produced — merge and re-parent candidates — and lets the user approve a subset
 * before anything is written. Applies are NOT auto-committed: the page reminds
 * the user that git is the undo.
 */

type Merge = EnrichedMerge;
type Reparent = EnrichedReparent;
/** What GET /api/consolidate returns — the lib types are the contract. */
type Data = { status: ConsolidationStatus; proposal: EnrichedProposal };
/** What POST {op:"apply"} returns. */
type ApplyResult = { ok: boolean; results: ApplyResults };

const mergeKey = (m: Merge) => `m:${m.dissolve.id}`;
const reparentKey = (r: Reparent) => `r:${r.page.id}`;
const pct = (s: number) => `${Math.round(s * 100)}%`;

async function fetchConsolidation(): Promise<Data> {
  const res = await fetch("/api/consolidate", { cache: "no-store" });
  const result = await readActionResponse<Data>(res);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function defaultSelection(data: Data): Set<string> {
  return new Set([
    ...data.proposal.merges.map(mergeKey),
    ...data.proposal.reparents.filter((r) => r.confident).map(reparentKey),
  ]);
}

export function ConsolidateView() {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "loaded"; data: Data }
    | { kind: "applying" }
    | { kind: "done"; result: ApplyResult }
  >({ kind: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const data = await fetchConsolidation();
      setState({ kind: "loaded", data });
      // Pre-check merges and only the *confident* re-parents (≥0.6). Weaker
      // re-parent suggestions are listed but left unchecked for the user to
      // approve deliberately.
      setSelected(defaultSelection(data));
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    let active = true;
    void fetchConsolidation().then(
      (data) => {
        if (!active) return;
        setState({ kind: "loaded", data });
        setSelected(defaultSelection(data));
      },
      (err: unknown) => {
        if (!active) return;
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const apply = async (data: Data) => {
    const merges = data.proposal.merges
      .filter((m) => selected.has(mergeKey(m)))
      .map((m) => ({ keep: m.keep.id, dissolve: m.dissolve.id }));
    const reparents = data.proposal.reparents
      .filter((r) => selected.has(reparentKey(r)))
      .map((r) => ({ page: r.page.id, newParent: r.newParent.id }));
    setState({ kind: "applying" });
    try {
      const res = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "apply", merges, reparents }),
      });
      const result = await readActionResponse<ApplyResult>(res);
      if (!result.ok) {
        setState({ kind: "error", message: result.error });
        return;
      }
      setState({ kind: "done", result: result.data });
      router.refresh();
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const dismiss = async () => {
    setState({ kind: "applying" });
    try {
      await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "mark-consolidated" }),
      });
      router.push("/");
      router.refresh();
    } catch {
      await load();
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-8 pb-24 pt-10">
      <div className="mb-1 flex items-center gap-2">
        <Combine className="size-5 text-primary" />
        <h1 className="text-2xl font-semibold tracking-tight">Consolidate</h1>
      </div>
      <p className="mb-6 text-sm text-muted-foreground">
        Merge duplicate pages and re-file unparented content roots. Nothing is written
        until you apply, and applied changes land on disk uncommitted —{" "}
        <strong>git is your undo</strong>.
      </p>

      {state.kind === "loading" && (
        <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Analyzing the wiki…
        </div>
      )}

      {state.kind === "error" && (
        <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" /> {state.message}
        </div>
      )}

      {state.kind === "applying" && (
        <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Applying…
        </div>
      )}

      {state.kind === "done" && <DoneView result={state.result} onBack={() => router.push("/")} />}

      {state.kind === "loaded" && (
        <LoadedView
          data={state.data}
          selected={selected}
          onToggle={toggle}
          onApply={() => apply(state.data)}
          onDismiss={dismiss}
        />
      )}
    </div>
  );
}

function StatusBar({ status }: { status: ConsolidationStatus }) {
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-muted/20 px-4 py-2.5 text-xs">
      <span>
        <span className="font-medium">{status.currentCount}</span>{" "}
        <span className="text-muted-foreground">pages</span>
      </span>
      <span>
        <span className="font-medium">{status.sinceCount}</span>{" "}
        <span className="text-muted-foreground">
          added since last consolidation{status.baseline === null ? " (no baseline yet)" : ""}
        </span>
      </span>
      <span
        className={`ml-auto rounded-full px-2 py-0.5 font-medium ${
          status.due
            ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100"
            : "bg-muted text-muted-foreground"
        }`}
      >
        {status.due ? "Consolidation due" : "Not due"}
      </span>
    </div>
  );
}

function LoadedView({
  data,
  selected,
  onToggle,
  onApply,
  onDismiss,
}: {
  data: Data;
  selected: Set<string>;
  onToggle: (key: string) => void;
  onApply: () => void;
  onDismiss: () => void;
}) {
  const { merges, reparents } = data.proposal;
  const empty = merges.length === 0 && reparents.length === 0;
  const selectedCount =
    merges.filter((m) => selected.has(mergeKey(m))).length +
    reparents.filter((r) => selected.has(reparentKey(r))).length;

  return (
    <>
      <StatusBar status={data.status} />

      {empty ? (
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          Nothing to consolidate right now — no duplicate pages or unparented content
          roots with a suitable parent were found.
        </div>
      ) : (
        <div className="space-y-6">
          {merges.length > 0 && (
            <section>
              <h2 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <GitMerge className="size-3.5" /> Merge ({merges.length})
              </h2>
              <ul className="space-y-2">
                {merges.map((m) => {
                  const key = mergeKey(m);
                  return (
                    <li key={key}>
                      <Row checked={selected.has(key)} onToggle={() => onToggle(key)} score={m.score}>
                        <span className="font-medium">{m.dissolve.title}</span>
                        <ArrowRight className="mx-1 inline size-3 text-muted-foreground" />
                        <span className="font-medium">{m.keep.title}</span>
                        <span className="ml-1 text-muted-foreground">
                          · {m.sharedRefs.length} shared reference
                          {m.sharedRefs.length === 1 ? "" : "s"}
                        </span>
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {reparents.length > 0 && (
            <section>
              <h2 className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <FolderTree className="size-3.5" /> Re-parent ({reparents.length})
              </h2>
              {reparents.some((r) => !r.confident) && (
                <p className="mb-2 text-xs text-muted-foreground">
                  Checked rows are high-confidence matches. Unchecked rows are
                  weaker suggestions ranked by overlap — review and tick the
                  ones that belong before applying.
                </p>
              )}
              <ul className="space-y-2">
                {reparents.map((r) => {
                  const key = reparentKey(r);
                  return (
                    <li key={key}>
                      <Row checked={selected.has(key)} onToggle={() => onToggle(key)} score={r.score}>
                        File <span className="font-medium">{r.page.title}</span> under{" "}
                        <span className="font-medium">{r.newParent.title}</span>
                        {!r.confident && (
                          <span className="ml-1 text-muted-foreground">· suggested</span>
                        )}
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <button
              onClick={onDismiss}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Dismiss — mark consolidated
            </button>
            <button
              onClick={onApply}
              disabled={selectedCount === 0}
              className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Combine className="size-3.5" />
              Apply {selectedCount} selected
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Row({
  checked,
  onToggle,
  score,
  children,
}: {
  checked: boolean;
  onToggle: () => void;
  score: number;
  children: React.ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2.5 text-sm transition-colors hover:bg-muted/40">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="size-4 shrink-0 accent-primary"
      />
      <span className="min-w-0 flex-1">{children}</span>
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        {pct(score)}
      </span>
    </label>
  );
}

function DoneView({ result, onBack }: { result: ApplyResult; onBack: () => void }) {
  const { merged, reparented, failed } = result.results;
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 dark:border-emerald-900 dark:bg-emerald-950/40">
        <CheckCircle2 className="mt-0.5 size-4 text-emerald-600 dark:text-emerald-400" />
        <div className="text-sm">
          <p className="font-medium text-emerald-900 dark:text-emerald-100">
            Consolidation applied.
          </p>
          <p className="mt-0.5 text-emerald-800 dark:text-emerald-200">
            {merged.length} merged · {reparented.length} re-parented
            {failed.length > 0 ? ` · ${failed.length} failed` : ""}.
          </p>
          <p className="mt-1 text-xs text-emerald-700/80 dark:text-emerald-300/80">
            Changes are on disk, uncommitted — review the diff and commit when you&apos;re happy.
          </p>
        </div>
      </div>

      {failed.length > 0 && (
        <ul className="space-y-1 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          {failed.map((f, i) => (
            <li key={i}>
              <span className="font-mono">{f.op}</span> — {f.error}
            </li>
          ))}
        </ul>
      )}

      <button
        onClick={onBack}
        className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        Done — back to wiki <ArrowRight className="size-3" />
      </button>
    </div>
  );
}
