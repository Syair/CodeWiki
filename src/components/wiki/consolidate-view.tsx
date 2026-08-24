"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Combine,
  GitMerge,
  FolderTree,
  Loader2,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  RefreshCw,
  Network,
  Sparkles,
} from "lucide-react";
import type {
  ConsolidationStatus,
  EnrichedMerge,
  EnrichedProposal,
  EnrichedReparent,
} from "@/lib/wiki/consolidate";
import type { CandidateVerdict } from "@/lib/wiki/consolidate-judge";
import type { ApplyResults } from "@/lib/wiki/consolidate-apply";
import { readActionResponse } from "@/lib/http/action-result";
import type {
  AreaRefreshStrategy,
  AreaAssignment,
  ReclusteredAreaDelta,
  DissolvedAreaDelta,
  PossiblyMisparentedPage,
} from "@/lib/wiki/refresh-areas";
import type {
  AreaRefreshPreview,
  NamedNewArea,
} from "@/lib/wiki/refresh-areas-service";
import { CategorizeWikiControl } from "./categorize-wiki-control";
import { AgentModelBadge } from "./agent-model-control";
import { useAgents, type Agent as DetectedAgent } from "./use-agents";

/**
 * Consolidation review surface (ADR-0015). Shows the heuristic's proposal —
 * merge and re-parent candidates — and lets the user approve a subset before
 * anything is written. The optional judge pass sends the candidates (titles,
 * purposes, and Category shelves only) to the Maintenance Agent for a semantic
 * verdict: flagged rows stay listed but are unchecked and carry the objection.
 * Cross-Category moves render a shelf-transition warning so a reviewer can't
 * rubber-stamp a page off its shelf. Applies are NOT auto-committed: the page
 * reminds the user that git is the undo.
 */

type Merge = EnrichedMerge;
type Reparent = EnrichedReparent;
/** What GET /api/consolidate returns — the lib types are the contract. */
type Data = { status: ConsolidationStatus; proposal: EnrichedProposal };
/** What POST {op:"apply"} returns. */
type ApplyResult = { ok: boolean; results: ApplyResults };

/**
 * A row's key is the *move* it proposes — subject and destination — not the
 * subject alone. The judge re-derives the proposal from live state, so a key
 * that named only the page let a verdict about "file P under X" attach to a
 * displayed row proposing "file P under Y". With the destination in the key, a
 * candidate that changed underneath the view simply stays unjudged, which is
 * what the surface always claimed to do.
 */
const mergeKey = (m: Merge) => `m:${m.dissolve.id}->${m.keep.id}`;
const reparentKey = (r: Reparent) => `r:${r.page.id}->${r.newParent.id}`;
/** Verdicts join to rows by the same key scheme the selection set uses. */
const verdictKey = (v: CandidateVerdict) =>
  `${v.kind === "merge" ? "m" : "r"}:${v.id}->${v.target}`;
const pct = (s: number) => `${Math.round(s * 100)}%`;

type JudgeState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "error"; message: string }
  | { kind: "done"; verdicts: Map<string, CandidateVerdict> };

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

export function ConsolidateView({
  initialMode = "standard",
}: {
  initialMode?: "standard" | "refresh-areas";
}) {
  if (initialMode === "refresh-areas") return <RefreshAreasView />;
  return <StandardConsolidateView />;
}

function StandardConsolidateView() {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "loaded"; data: Data }
    | { kind: "applying" }
    | { kind: "done"; result: ApplyResult }
  >({ kind: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const { agents, agentId, model, effort } = useAgents({ profile: "maintenance" });
  const [judge, setJudge] = useState<JudgeState>({ kind: "idle" });

  const load = useCallback(async () => {
    try {
      const data = await fetchConsolidation();
      setState({ kind: "loaded", data });
      // Pre-check merges and only the *confident* re-parents (≥0.6). Weaker
      // re-parent suggestions are listed but left unchecked for the user to
      // approve deliberately.
      setSelected(defaultSelection(data));
      // Verdicts are per-proposal; a reloaded proposal starts unjudged.
      setJudge({ kind: "idle" });
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  const runJudge = useCallback(async () => {
    if (!agentId) return;
    setJudge({ kind: "running" });
    try {
      const res = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "judge",
          agentId,
          model: model || undefined,
          effort: effort || undefined,
        }),
      });
      const result = await readActionResponse<{ ok: true; verdicts: CandidateVerdict[] }>(res);
      if (!result.ok) throw new Error(result.error);
      const verdicts = new Map(result.data.verdicts.map((v) => [verdictKey(v), v]));
      setJudge({ kind: "done", verdicts });
      // A flag never removes a row — it only keeps the flagged candidate out
      // of the pre-checked set a reviewer bulk-applies.
      setSelected((s) => new Set([...s].filter((k) => verdicts.get(k)?.verdict !== "flag")));
    } catch (err) {
      setJudge({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }, [agentId, model, effort]);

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
        Merge duplicate pages and re-file unparented or mis-filed content pages. Nothing is written
        until you apply, and applied changes land on disk uncommitted —{" "}
        <strong>git is your undo</strong>.
      </p>

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div>
          <p className="text-sm font-medium">Area structure</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Reassign files or re-cluster existing Areas, even when there are no
            Unmapped files.
          </p>
        </div>
        <Link
          href="/wiki/consolidate?refresh=areas"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium shadow-sm hover:bg-muted"
        >
          <RefreshCw className="size-3.5" />
          Refresh Areas
        </Link>
      </div>

      {/* Categorizing re-parents top-level Pages, which is exactly the input
          the proposal below is derived from — and under ADR-0050 it also
          changes which moves are *legal* for those Pages (a direct Category
          child may only descend within its own shelf). Re-read rather than
          leave a proposal on screen that the wiki no longer supports. */}
      <CategorizeWikiControl onApplied={() => void load()} />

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
          verdicts={judge.kind === "done" ? judge.verdicts : null}
          judgeBar={
            <JudgeBar
              judge={judge}
              agents={agents}
              agentId={agentId}
              model={model}
              effort={effort}
              onRun={() => void runJudge()}
            />
          }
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
  verdicts,
  judgeBar,
  onToggle,
  onApply,
  onDismiss,
}: {
  data: Data;
  selected: Set<string>;
  verdicts: Map<string, CandidateVerdict> | null;
  judgeBar: React.ReactNode;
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

      {!empty && judgeBar}

      {empty ? (
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          Nothing to consolidate right now — no duplicate pages or content pages with
          a suitable parent were found.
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
                  const verdict = verdicts?.get(key) ?? null;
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
                        {verdict?.verdict === "endorse" && <EndorsedMark />}
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {m.keep.purpose}
                        </span>
                        {m.crossCategory && m.dissolveCategory && m.keepCategory && (
                          <CategoryTransition
                            from={m.dissolveCategory.title}
                            to={m.keepCategory.title}
                            verb="Folds content out of"
                          />
                        )}
                        {verdict?.verdict === "flag" && <FlagNote reason={verdict.reason} />}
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
              {reparents.some((r) => r.currentParent !== null) && (
                <p className="mb-2 text-xs text-muted-foreground">
                  Existing-parent moves show the current and proposed parent. They
                  are surfaced only when the proposed parent has materially better
                  reference coverage.
                </p>
              )}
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
                  const verdict = verdicts?.get(key) ?? null;
                  return (
                    <li key={key}>
                      <Row checked={selected.has(key)} onToggle={() => onToggle(key)} score={r.score}>
                        <span className="font-medium">{r.page.title}</span>{" "}
                        {r.currentParent ? (
                          <>
                            <span className="text-muted-foreground">from</span>{" "}
                            <span className="font-medium">{r.currentParent.title}</span>
                            <ArrowRight className="mx-1 inline size-3 text-muted-foreground" />
                            <span className="font-medium">{r.newParent.title}</span>
                            <span className="ml-1 text-muted-foreground">
                              · {pct(r.improvement)} better fit
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="text-muted-foreground">under</span>{" "}
                            <span className="font-medium">{r.newParent.title}</span>
                          </>
                        )}
                        {!r.confident && (
                          <span className="ml-1 text-muted-foreground">· suggested</span>
                        )}
                        {verdict?.verdict === "endorse" && <EndorsedMark />}
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {r.newParent.purpose}
                        </span>
                        {r.categoryChanged && r.currentCategory && r.newCategory && (
                          <CategoryTransition
                            from={r.currentCategory.title}
                            to={r.newCategory.title}
                            verb="Moves out of"
                          />
                        )}
                        {verdict?.verdict === "flag" && <FlagNote reason={verdict.reason} />}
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
    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 text-sm transition-colors hover:bg-muted/40">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className="min-w-0 flex-1">{children}</span>
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        {pct(score)}
      </span>
    </label>
  );
}

/** Subtle inline check on a row the judge endorsed. */
function EndorsedMark() {
  return (
    <CheckCircle2
      className="ml-1.5 inline size-3 text-emerald-600 dark:text-emerald-400"
      aria-label="Endorsed by the Agent"
    />
  );
}

/**
 * The shelf-transition warning: a move (or merge) that changes which Category
 * a page's content lives under is the change a reviewer most needs to notice,
 * so it renders as its own amber line, not a suffix on the fit percentage.
 */
function CategoryTransition({ from, to, verb }: { from: string; to: string; verb: string }) {
  return (
    <span className="mt-1 flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
      <FolderTree className="size-3 shrink-0" aria-hidden="true" />
      {verb} <span className="font-semibold">{from}</span>
      <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
      <span className="font-semibold">{to}</span>
    </span>
  );
}

/** The judge's objection on a flagged row — the reason it was un-checked. */
function FlagNote({ reason }: { reason?: string }) {
  return (
    <span className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
      <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <span>Agent flagged: {reason ?? "no reason given"}</span>
    </span>
  );
}

/**
 * The judge control (ADR-0015's "an agent judges the proposal"). Runs the
 * Maintenance Agent over the current candidates for a meaning-only sanity
 * check; flags un-check rows and attach the objection.
 */
function JudgeBar({
  judge,
  agents,
  agentId,
  model,
  effort,
  onRun,
}: {
  judge: JudgeState;
  agents: DetectedAgent[] | null;
  agentId: string;
  model: string;
  effort: string;
  onRun: () => void;
}) {
  const flagged =
    judge.kind === "done"
      ? [...judge.verdicts.values()].filter((v) => v.verdict === "flag").length
      : 0;
  const disabled = agents === null || !agentId || judge.kind === "running";

  return (
    <div className="mb-5 rounded-lg border border-border bg-muted/20 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Sparkles className="size-3.5 text-primary" aria-hidden="true" /> Agent review
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Ask the Maintenance Agent to sanity-check each candidate by meaning.
            Flagged rows stay listed but are un-checked and carry the objection.
            The Agent sees titles and purposes only — never source.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {agents === null ? (
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> Detecting Maintenance Agent...
              </span>
            ) : agentId ? (
              <AgentModelBadge
                agents={agents}
                agentId={agentId}
                model={model}
                effort={effort}
                prefix="Maintenance"
                framed={false}
              />
            ) : (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                No configured Agent is available.
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onRun}
          disabled={disabled}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium shadow-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          {judge.kind === "running" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
          {judge.kind === "running" ? "Reviewing..." : "Review with Agent"}
        </button>
      </div>

      {judge.kind === "error" && (
        <p className="mt-3 flex items-start gap-2 border-t border-red-200 pt-3 text-xs text-red-800 dark:border-red-900 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> {judge.message}
        </p>
      )}

      {judge.kind === "done" && (
        <p className="mt-3 flex items-start gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          {flagged === 0
            ? "The Agent endorsed every candidate."
            : `The Agent flagged ${flagged} candidate${flagged === 1 ? "" : "s"} — flagged rows below are un-checked and show the objection.`}
        </p>
      )}
    </div>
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

type RefreshResult = {
  assigned: number;
  created: { id: string; slug: string; title: string }[];
  refreshed: string[];
  dissolved: string[];
  beforeUnmapped: number;
  afterUnmapped: number;
  coverage: {
    files: number;
    documented: number;
    mapped: number;
    unmapped: number;
  };
  areas: {
    id: string;
    title: string;
    documented: number;
    mapped: number;
    total: number;
  }[];
};

type RefreshState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "preview"; preview: AreaRefreshPreview }
  | { kind: "applying" }
  | { kind: "done"; result: RefreshResult };

function RefreshAreasView() {
  const router = useRouter();
  const { agents, agentId, model, effort, loadError } = useAgents({
    profile: "maintenance",
  });
  const [strategy, setStrategy] = useState<AreaRefreshStrategy>("assign");
  const [state, setState] = useState<RefreshState>({ kind: "idle" });
  const [selectedAssignments, setSelectedAssignments] = useState<Set<string>>(
    new Set(),
  );
  const [selectedNewAreas, setSelectedNewAreas] = useState<Set<string>>(
    new Set(),
  );
  const [names, setNames] = useState<NamedNewArea[]>([]);

  const chooseStrategy = (next: AreaRefreshStrategy) => {
    setStrategy(next);
    setState({ kind: "idle" });
    setSelectedAssignments(new Set());
    setSelectedNewAreas(new Set());
    setNames([]);
  };

  const preview = async () => {
    setState({ kind: "loading" });
    try {
      const response = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "refresh-areas-preview",
          strategy,
          agentId: agentId || undefined,
          model: model || undefined,
          effort: effort || undefined,
        }),
      });
      const parsed = await readActionResponse<{
        ok: true;
        preview: AreaRefreshPreview;
      }>(response);
      if (!parsed.ok) throw new Error(parsed.error);
      const next = parsed.data.preview;
      setSelectedAssignments(
        new Set(next.assignments.map((assignment) => assignment.path)),
      );
      setSelectedNewAreas(new Set(next.newAreas.map((area) => area.key)));
      setNames(next.namedNewAreas);
      setState({ kind: "preview", preview: next });
    } catch (error) {
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const apply = async (proposal: AreaRefreshPreview) => {
    setState({ kind: "applying" });
    try {
      const response = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "refresh-areas-apply",
          strategy,
          token: proposal.token,
          names:
            strategy === "recluster"
              ? names
              : names.filter((area) => selectedNewAreas.has(area.key)),
          selectedAssignments: [...selectedAssignments],
          selectedNewAreas: [...selectedNewAreas],
        }),
      });
      const parsed = await readActionResponse<{
        ok: true;
        result: RefreshResult;
      }>(response);
      if (!parsed.ok) throw new Error(parsed.error);
      setState({ kind: "done", result: parsed.data.result });
      router.refresh();
    } catch (error) {
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-8 pb-24 pt-10">
      <div className="mb-1 flex items-center gap-2">
        <RefreshCw className="size-5 text-primary" />
        <h1 className="text-2xl font-semibold tracking-tight">Refresh Areas</h1>
      </div>
      <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
        Bring Area jurisdiction back in sync with the current import graph.
        Boundaries are computed mechanically; the Maintenance Agent only names
        genuinely new Areas. Nothing is written until you review and apply.
      </p>

      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <StrategyCard
          active={strategy === "assign"}
          icon={RefreshCw}
          title="Assign new files"
          description="Keep every existing Area boundary and attach Unmapped files by strongest import weight. Recommended."
          onClick={() => chooseStrategy("assign")}
        />
        <StrategyCard
          active={strategy === "recluster"}
          icon={Network}
          title="Re-cluster everything"
          description="Re-run Louvain over the full codebase. Can split, merge, create, or dissolve Areas; applies as one structural change."
          onClick={() => chooseStrategy("recluster")}
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div className="text-xs text-muted-foreground">
          {agents === null
            ? "Detecting the Maintenance Agent..."
            : agentId
              ? `New Area naming: ${agentId}${model ? ` / ${model}` : " / CLI default"}${effort ? ` / ${effort}` : ""}`
              : "No Maintenance Agent is available. Mechanical previews work unless a new Area needs a name."}
          {loadError ? ` ${loadError}` : ""}
        </div>
        <button
          type="button"
          onClick={() => void preview()}
          disabled={state.kind === "loading" || state.kind === "applying"}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {state.kind === "loading" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Build preview
        </button>
      </div>

      {state.kind === "idle" && (
        <p className="mt-8 text-sm text-muted-foreground">
          Choose a strategy, then build the current partition delta.
        </p>
      )}
      {state.kind === "loading" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading the import graph and matching Areas...
        </div>
      )}
      {state.kind === "applying" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Applying the structural change. This step cannot be cancelled.
        </div>
      )}
      {state.kind === "error" && (
        <div className="mt-6 flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{state.message}</span>
        </div>
      )}
      {state.kind === "preview" && (
        <RefreshPreviewView
          preview={state.preview}
          selectedAssignments={selectedAssignments}
          selectedNewAreas={selectedNewAreas}
          names={names}
          onToggleAssignment={(path) =>
            setSelectedAssignments((current) => toggled(current, path))
          }
          onToggleNewArea={(key) =>
            setSelectedNewAreas((current) => toggled(current, key))
          }
          onChangeName={(key, patch) =>
            setNames((current) =>
              current.map((area) =>
                area.key === key ? { ...area, ...patch } : area,
              ),
            )
          }
          onApply={() => void apply(state.preview)}
        />
      )}
      {state.kind === "done" && (
        <RefreshDone
          result={state.result}
          onCoverage={() => router.push("/wiki/coverage")}
        />
      )}
    </div>
  );
}

function toggled(values: Set<string>, key: string): Set<string> {
  const next = new Set(values);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function StrategyCard({
  active,
  icon: Icon,
  title,
  description,
  onClick,
}: {
  active: boolean;
  icon: typeof RefreshCw;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-lg border p-4 text-left transition-colors ${
        active
          ? "border-primary bg-primary/5 ring-1 ring-primary/20"
          : "border-border hover:bg-muted/30"
      }`}
    >
      <span className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="size-4" />
        {title}
      </span>
      <span className="mt-1.5 block text-xs leading-5 text-muted-foreground">
        {description}
      </span>
    </button>
  );
}

function RefreshPreviewView({
  preview,
  selectedAssignments,
  selectedNewAreas,
  names,
  onToggleAssignment,
  onToggleNewArea,
  onChangeName,
  onApply,
}: {
  preview: AreaRefreshPreview;
  selectedAssignments: Set<string>;
  selectedNewAreas: Set<string>;
  names: NamedNewArea[];
  onToggleAssignment: (path: string) => void;
  onToggleNewArea: (key: string) => void;
  onChangeName: (
    key: string,
    patch: Partial<Pick<NamedNewArea, "title" | "purpose">>,
  ) => void;
  onApply: () => void;
}) {
  const selectedCount =
    preview.strategy === "recluster"
      ? preview.reclusteredAreas.length +
        preview.newAreas.length +
        preview.dissolvedAreas.length
      : selectedAssignments.size + selectedNewAreas.size;
  const noChanges =
    preview.assignments.length === 0 &&
    preview.newAreas.length === 0 &&
    preview.reclusteredAreas.every(
      (area) => area.added.length === 0 && area.removed.length === 0,
    ) &&
    preview.dissolvedAreas.length === 0;
  const invalidName = names.some(
    (area) =>
      (preview.strategy === "recluster" || selectedNewAreas.has(area.key)) &&
      (!area.title.trim() || !area.purpose.trim()),
  );

  return (
    <div className="mt-7 space-y-6">
      <div className="grid grid-cols-3 gap-3">
        <DeltaStat label="Unmapped before" value={preview.beforeUnmapped} />
        <DeltaStat
          label="Unmapped after"
          value={
            preview.strategy === "assign"
              ? preview.beforeUnmapped -
                selectedAssignments.size -
                [...selectedNewAreas].reduce(
                  (sum, key) =>
                    sum +
                    (preview.newAreas.find((area) => area.key === key)?.files
                      .length ?? 0),
                  0,
                )
              : preview.afterUnmapped
          }
        />
        <DeltaStat label="New Areas" value={preview.newAreas.length} />
      </div>

      {noChanges ? (
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          The Area partition already matches this strategy. Nothing to apply.
        </div>
      ) : (
        <>
          {preview.assignments.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                File assignments ({preview.assignments.length})
              </h2>
              <ul className="mt-2 max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border px-3">
                {preview.assignments.map((assignment) => (
                  <AssignmentRow
                    key={assignment.path}
                    assignment={assignment}
                    checked={selectedAssignments.has(assignment.path)}
                    onToggle={() => onToggleAssignment(assignment.path)}
                  />
                ))}
              </ul>
            </section>
          )}

          {preview.reclusteredAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Existing identities preserved ({preview.reclusteredAreas.length})
              </h2>
              <ul className="mt-2 space-y-2">
                {preview.reclusteredAreas.map((area) => (
                  <ReclusterRow key={area.areaId} area={area} />
                ))}
              </ul>
            </section>
          )}

          {preview.namedNewAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                New Areas ({preview.namedNewAreas.length})
              </h2>
              <div className="mt-2 space-y-3">
                {names.map((area) => (
                  <NewAreaEditor
                    key={area.key}
                    area={area}
                    checked={
                      preview.strategy === "recluster" ||
                      selectedNewAreas.has(area.key)
                    }
                    locked={preview.strategy === "recluster"}
                    onToggle={() => onToggleNewArea(area.key)}
                    onChange={(patch) => onChangeName(area.key, patch)}
                  />
                ))}
              </div>
            </section>
          )}

          {preview.dissolvedAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Areas dissolved ({preview.dissolvedAreas.length})
              </h2>
              <ul className="mt-2 space-y-2">
                {preview.dissolvedAreas.map((area) => (
                  <DissolveRow key={area.areaId} area={area} />
                ))}
              </ul>
            </section>
          )}

          {preview.possiblyMisparentedPages.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Possibly misparented Pages (
                {preview.possiblyMisparentedPages.length})
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Their cited files leave the current Area. They are review-only
                signals and are not moved automatically.
              </p>
              <ul className="mt-2 space-y-2">
                {preview.possiblyMisparentedPages.map((page) => (
                  <MisparentedRow
                    key={page.pageId}
                    page={page}
                    newAreas={names}
                    existingAreas={preview.reclusteredAreas}
                  />
                ))}
              </ul>
            </section>
          )}

          {preview.strategy === "recluster" && (
            <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
              Re-cluster is one dependent partition. Approval applies every row
              together so files cannot be left claimed twice or by no Area.
            </p>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <p className="text-xs text-muted-foreground">
              Changes land on disk uncommitted. Git remains the undo.
            </p>
            <button
              type="button"
              onClick={onApply}
              disabled={selectedCount === 0 || invalidName}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              <RefreshCw className="size-3.5" />
              Apply {selectedCount} change{selectedCount === 1 ? "" : "s"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function DeltaStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

function AssignmentRow({
  assignment,
  checked,
  onToggle,
}: {
  assignment: AreaAssignment;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <li>
      <label className="flex cursor-pointer items-center gap-3 py-2.5 text-sm">
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          className="size-4 accent-primary"
        />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          {assignment.path}
        </span>
        <ArrowRight className="size-3 text-muted-foreground" />
        <span className="w-40 truncate text-right text-xs font-medium">
          {assignment.areaTitle}
        </span>
        <span
          className="w-12 text-right text-[10px] text-muted-foreground"
          title="Summed import-edge weight to this Area"
        >
          w={assignment.weight}
        </span>
      </label>
    </li>
  );
}

function ReclusterRow({ area }: { area: ReclusteredAreaDelta }) {
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">{area.title}</span>
        <span className="text-xs text-muted-foreground">
          {area.files.length} files · {Math.round(area.overlap * 100)}% identity
          overlap
        </span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        +{area.added.length} added · −{area.removed.length} removed · Page id{" "}
        <span className="font-mono">{area.areaId}</span> is kept
      </p>
    </li>
  );
}

function NewAreaEditor({
  area,
  checked,
  locked,
  onToggle,
  onChange,
}: {
  area: NamedNewArea;
  checked: boolean;
  locked: boolean;
  onToggle: () => void;
  onChange: (
    patch: Partial<Pick<NamedNewArea, "title" | "purpose">>,
  ) => void;
}) {
  return (
    <div className="rounded-md border border-border p-3">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={checked}
          disabled={locked}
          onChange={onToggle}
          className="mt-2 size-4 accent-primary"
        />
        <div className="min-w-0 flex-1 space-y-2">
          <input
            value={area.title}
            onChange={(event) => onChange({ title: event.target.value })}
            aria-label="New Area title"
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm font-medium"
          />
          <textarea
            value={area.purpose}
            onChange={(event) => onChange({ purpose: event.target.value })}
            aria-label="New Area purpose"
            rows={2}
            className="w-full resize-y rounded-md border border-input bg-background px-2.5 py-1.5 text-xs leading-5"
          />
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">
              {area.files.length} member file{area.files.length === 1 ? "" : "s"}
            </summary>
            <ul className="mt-1 max-h-36 overflow-y-auto pl-4 font-mono text-[11px] text-muted-foreground">
              {area.files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          </details>
        </div>
      </div>
    </div>
  );
}

function DissolveRow({ area }: { area: DissolvedAreaDelta }) {
  const target = area.successor
    ? area.successor.kind === "existing"
      ? `Area ${area.successor.areaId}`
      : `new Area ${area.successor.key}`
    : "no successor";
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <span className="font-medium">{area.title}</span>
      <span className="ml-2 text-xs text-muted-foreground">
        dissolves into {target}; inbound links and child Pages are reconciled
        before deletion
      </span>
    </li>
  );
}

function MisparentedRow({
  page,
  newAreas,
  existingAreas,
}: {
  page: PossiblyMisparentedPage;
  newAreas: NamedNewArea[];
  existingAreas: ReclusteredAreaDelta[];
}) {
  const target = page.suggestedArea;
  let suggested = "manual review";
  if (target?.kind === "existing") {
    suggested =
      existingAreas.find((area) => area.areaId === target.areaId)?.title ??
      target.areaId;
  } else if (target?.kind === "new") {
    suggested =
      newAreas.find((area) => area.key === target.key)?.title ?? target.key;
  }
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <span className="font-medium">{page.title}</span>
        <span className="text-xs text-muted-foreground">
          {page.currentAreaTitle} <ArrowRight className="inline size-3" />{" "}
          {suggested}
        </span>
      </div>
      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
        {page.filesLeaving.join(", ")}
      </p>
    </li>
  );
}

function RefreshDone({
  result,
  onCoverage,
}: {
  result: RefreshResult;
  onCoverage: () => void;
}) {
  return (
    <div className="mt-7 space-y-4">
      <div className="rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100">
        <p className="font-medium">Area partition refreshed.</p>
        <p className="mt-1">
          Unmapped {result.beforeUnmapped} <ArrowRight className="inline size-3" />{" "}
          {result.afterUnmapped} · {result.assigned} files assigned ·{" "}
          {result.created.length} Areas created · {result.dissolved.length} dissolved.
        </p>
        <p className="mt-1 text-xs opacity-80">
          Newly claimed files are now Mapped, not Documented. The Gap list is the
          handoff to normal Area planning.
        </p>
      </div>
      {result.areas.length > 0 && (
        <details className="rounded-md border border-border px-4 py-3">
          <summary className="cursor-pointer text-xs font-medium">
            Resulting Area counts
          </summary>
          <ul className="mt-2 divide-y divide-border">
            {result.areas.map((area) => (
              <li
                key={area.id}
                className="flex items-center justify-between gap-3 py-1.5 text-xs"
              >
                <span className="truncate">{area.title}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {area.documented} documented · {area.mapped} mapped ·{" "}
                  {area.total} total
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <button
        type="button"
        onClick={onCoverage}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        Open updated Coverage <ArrowRight className="size-3" />
      </button>
    </div>
  );
}
