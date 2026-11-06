"use client";

/**
 * The Review workbench (ADR-0070): pick two revisions, then read the
 * untouched code worth checking beside the diff. Three columns: candidates
 * and the full change list; why a candidate is listed, the diff and its
 * source; the Agent's reading, the snapshot's Pages and follow-up questions.
 * On a narrow screen one column shows at a time.
 *
 * Read-only by charter. Nothing is persisted: closing the page closes the
 * session and its worktrees, and a reload starts over.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitCompareArrows, Loader2, X } from "lucide-react";
import { useAgents } from "@/components/wiki/use-agents";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import { AUTO_EXPLAIN_COUNT } from "@/lib/review/reasons";
import type { ReviewPayload, ReviewRefs, ReviewTurn } from "@/lib/review/wire";
import { CandidateList, ChangeList } from "./candidate-list";
import { CandidateCode, DiffView } from "./code-pane";
import { ContextPane } from "./context-pane";
import {
  askFollowUp,
  cancelExplanation,
  closeReview,
  fetchRefs,
  isSessionGone,
  openReview,
  requestExplanation,
  type AgentChoice,
  type ReviewRange,
} from "./review-client";
import type { ExplanationState, FollowUp } from "./review-state";

const short = (sha: string) => sha.slice(0, 8);

function RangeForm({ refs, busy, onOpen }: { refs: ReviewRefs | null; busy: boolean; onOpen(range: ReviewRange): void }) {
  const [comparison, setComparison] = useState<"branch" | "commits">("branch");
  // Defaults come from the refs; the workbench remounts this form when they arrive.
  const [base, setBase] = useState(refs?.defaultBase ?? "");
  const [head, setHead] = useState(refs?.current ?? "");
  const [before, setBefore] = useState(refs?.recent[1]?.sha ?? "");
  const ready = comparison === "branch" ? base.trim() && head.trim() : before.trim() && head.trim();
  const field = "min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || busy) return;
        onOpen(comparison === "branch" ? { comparison, base: base.trim(), head: head.trim() } : { comparison, before: before.trim(), head: head.trim() });
      }}
      className="flex flex-wrap items-end gap-3"
      aria-label="Choose what to compare"
    >
      <fieldset className="flex rounded-md border border-border text-xs">
        <legend className="sr-only">Comparison</legend>
        {(
          [
            ["branch", "Branch against base"],
            ["commits", "Two commits"],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className={`cursor-pointer px-2.5 py-1 first:rounded-l-md last:rounded-r-md ${comparison === value ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
            <input type="radio" name="comparison" value={value} checked={comparison === value} onChange={() => setComparison(value)} className="sr-only" />
            {label}
          </label>
        ))}
      </fieldset>
      {comparison === "branch" ? (
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
          Base
          <input className={field} list="review-branches" value={base} onChange={(e) => setBase(e.target.value)} />
        </label>
      ) : (
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
          Before
          <input className={field} list="review-commits" value={before} onChange={(e) => setBefore(e.target.value)} />
        </label>
      )}
      <label className="flex min-w-48 flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
        Head
        <input className={field} list={comparison === "branch" ? "review-branches" : "review-commits"} value={head} onChange={(e) => setHead(e.target.value)} />
      </label>
      <datalist id="review-branches">
        {refs?.branches.map((b) => (
          <option key={b} value={b} />
        ))}
      </datalist>
      <datalist id="review-commits">
        {refs?.recent.map((c) => (
          <option key={c.sha} value={c.sha}>
            {c.subject}
          </option>
        ))}
      </datalist>
      <button
        type="submit"
        disabled={!ready || busy}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <GitCompareArrows className="size-3.5" />}
        {busy ? "Pinning snapshot…" : "Compare"}
      </button>
    </form>
  );
}

function SnapshotLine({ payload, onClose }: { payload: ReviewPayload; onClose(): void }) {
  const { snapshot } = payload;
  const wiki = snapshot.wiki.kind === "unavailable" ? `no wiki (${snapshot.wiki.reason})` : `wiki ${snapshot.wiki.kind === "in-repo" ? "at before" : "repository"} ${short(snapshot.wiki.commit)}`;
  const gaps = payload.sources.filter((s) => s.status !== "ran" || s.notes.length);
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">
          {snapshot.comparison === "branch" ? `${snapshot.requested.head} against ${snapshot.requested.base} (from their merge-base)` : "Two commits"}
        </span>
        <span className="font-mono text-muted-foreground">
          {short(snapshot.before)} → {short(snapshot.head)}
        </span>
        <span className="text-muted-foreground">{wiki}</span>
        <span className="text-muted-foreground">policy {snapshot.policy}</span>
        <button type="button" onClick={onClose} className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 hover:bg-muted">
          <X className="size-3" /> Close review
        </button>
      </div>
      {gaps.length > 0 && (
        <ul className="text-[11px] text-muted-foreground">
          {gaps.map((s) => (
            <li key={s.source}>
              <span className="font-medium">{s.source}</span> {s.status}
              {s.notes.length ? `: ${s.notes.slice(0, 3).join("; ")}${s.notes.length > 3 ? ` (+${s.notes.length - 3} more)` : ""}` : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Pane = "list" | "code" | "context";

export function ReviewWorkbench() {
  const { selection } = useAgents({ profile: "maintenance" });
  const { agentId, model, effort } = selection;
  const agent = useMemo<AgentChoice>(() => agentSelectionBody({ agentId, model, effort }), [agentId, model, effort]);
  const [refs, setRefs] = useState<ReviewRefs | null>(null);
  const [payload, setPayload] = useState<ReviewPayload | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [tab, setTab] = useState<"candidates" | "changes">("candidates");
  const [selected, setSelected] = useState<string | null>(null);
  const [change, setChange] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane>("list");
  const [explanations, setExplanations] = useState<Record<string, ExplanationState>>({});
  const [followUps, setFollowUps] = useState<Record<string, FollowUp[]>>({});
  const askRef = useRef<AbortController | null>(null);
  const [asking, setAsking] = useState(false);
  const keyRef = useRef(0);
  // The session answers may land in: a late answer for a closed one is dropped.
  const liveSession = useRef<string | null>(null);

  useEffect(() => {
    fetchRefs().then(setRefs, (err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  // One session at a time; leaving the page or opening another closes it.
  const session = payload?.session ?? null;
  useEffect(() => {
    if (!session) return;
    const close = () => void closeReview(session);
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("pagehide", close);
      askRef.current?.abort();
      close();
    };
  }, [session]);

  const onError = useCallback((err: unknown) => {
    if (isSessionGone(err)) setGone(true);
  }, []);

  const explain = useCallback(
    (review: ReviewPayload, candidateId: string) => {
      const sessionId = review.session;
      setExplanations((m) => ({ ...m, [candidateId]: { status: "running" } }));
      requestExplanation(sessionId, candidateId, agent).then(
        (result) => {
          if (liveSession.current === sessionId) setExplanations((m) => ({ ...m, [candidateId]: result }));
        },
        (err: unknown) => {
          if (liveSession.current !== sessionId) return;
          onError(err);
          setExplanations((m) => ({
            ...m,
            [candidateId]: {
              status: "failed",
              candidate: candidateId,
              message: err instanceof Error ? err.message : String(err),
              cancelled: false,
              agent: { id: agent.agentId ?? "", model: agent.model ?? null, effort: agent.effort ?? null },
              channel: "none",
              revision: review.snapshot.head,
              tools: null,
              ms: 0,
              usage: null,
            },
          }));
        },
      );
    },
    [agent, onError],
  );

  const open = async (range: ReviewRange) => {
    setOpening(true);
    setError(null);
    try {
      const next = await openReview(range);
      liveSession.current = next.session;
      setPayload(next);
      setGone(false);
      setExplanations({});
      setFollowUps({});
      setTab("candidates");
      setChange(next.changes[0]?.path ?? null);
      setSelected(next.candidates[0]?.id ?? null);
      // The first few are explained without a click; the rest wait for one.
      for (const c of next.candidates.slice(0, AUTO_EXPLAIN_COUNT)) explain(next, c.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  const close = () => {
    liveSession.current = null;
    setPayload(null);
    setSelected(null);
    setGone(false);
  };

  const candidate = payload?.candidates.find((c) => c.id === selected) ?? null;

  const ask = async (question: string) => {
    if (!payload || !candidate) return;
    const id = candidate.id;
    const key = ++keyRef.current;
    const transcript: ReviewTurn[] = (followUps[id] ?? []).flatMap((f) => (f.answer?.status === "answered" ? [{ question: f.question, answer: f.answer.answer }] : []));
    setFollowUps((m) => ({ ...m, [id]: [...(m[id] ?? []), { key, question, answer: null, error: null }] }));
    const controller = new AbortController();
    askRef.current = controller;
    setAsking(true);
    const asked = payload.session;
    const settle = (patch: Partial<FollowUp>) => liveSession.current === asked && setFollowUps((m) => ({ ...m, [id]: (m[id] ?? []).map((f) => (f.key === key ? { ...f, ...patch } : f)) }));
    try {
      settle({ answer: await askFollowUp(payload.session, id, question, transcript, agent, controller.signal) });
    } catch (err) {
      onError(err);
      settle({ error: controller.signal.aborted ? "Cancelled." : err instanceof Error ? err.message : String(err) });
    } finally {
      if (askRef.current === controller) askRef.current = null;
      setAsking(false);
    }
  };

  const select = (id: string) => {
    setSelected(id);
    setPane("code");
  };

  const column = (which: Pane, extra = "") => `${pane === which ? "flex" : "hidden"} lg:flex min-h-0 min-w-0 flex-col ${extra}`;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="shrink-0 space-y-3 border-b border-border bg-muted/30 px-4 py-3 md:px-6">
        <div className="flex items-center gap-2">
          <GitCompareArrows className="size-4 text-muted-foreground" />
          <h1 className="text-sm font-semibold">Review</h1>
          <span className="text-xs text-muted-foreground">Untouched code worth reading beside a change. Candidates, not findings.</span>
        </div>
        {payload ? <SnapshotLine payload={payload} onClose={close} /> : <RangeForm key={refs ? "refs" : "none"} refs={refs} busy={opening} onOpen={open} />}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {gone && (
          <p role="alert" className="text-xs text-destructive">
            This review is no longer open (it was closed, replaced or idle too long).{" "}
            <button type="button" onClick={close} className="underline">
              Start again
            </button>
          </p>
        )}
      </header>

      {!payload ? (
        <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground">
          <p className="max-w-md leading-relaxed">
            {opening
              ? "Pinning both revisions and listing candidates. Large changes take a minute."
              : "Pick a branch and its base, or two commits. CodeWiki reads both from temporary worktrees, so your checkout, branches and wiki are left alone."}
          </p>
        </div>
      ) : (
        <>
          <div role="tablist" aria-label="Column" className="flex shrink-0 border-b border-border text-xs lg:hidden">
            {(
              [
                ["list", "List"],
                ["code", "Code"],
                ["context", "Context"],
              ] as const
            ).map(([value, label]) => (
              <button key={value} role="tab" type="button" aria-selected={pane === value} onClick={() => setPane(value)} className={`flex-1 py-2 ${pane === value ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}>
                {label}
              </button>
            ))}
          </div>
          <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(260px,340px)_minmax(0,1fr)_minmax(300px,420px)]">
            <aside className={column("list", "border-border lg:border-r")} aria-label="Candidates and changes">
              <div role="tablist" aria-label="List" className="flex shrink-0 border-b border-border text-xs">
                <button role="tab" type="button" aria-selected={tab === "candidates"} onClick={() => setTab("candidates")} className={`flex-1 py-2 ${tab === "candidates" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}>
                  Candidates ({payload.candidates.length})
                </button>
                <button role="tab" type="button" aria-selected={tab === "changes"} onClick={() => setTab("changes")} className={`flex-1 py-2 ${tab === "changes" ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`}>
                  All changes ({payload.changes.length})
                </button>
              </div>
              {tab === "candidates" ? (
                <CandidateList candidates={payload.candidates} selected={selected} onSelect={select} explanations={explanations} />
              ) : (
                <ChangeList
                  changes={payload.changes}
                  selected={change}
                  onSelect={(path) => {
                    setChange(path);
                    setPane("code");
                  }}
                />
              )}
            </aside>

            <section className={column("code")} aria-label="Code">
              {tab === "changes" && change ? (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <h2 className="border-b border-border px-4 py-1.5 font-mono text-xs">{change}</h2>
                  <DiffView session={payload.session} path={change} onError={onError} />
                </div>
              ) : candidate ? (
                <CandidateCode key={candidate.id} session={payload.session} candidate={candidate} onError={onError} />
              ) : (
                <p className="p-6 text-sm text-muted-foreground">Pick a candidate.</p>
              )}
            </section>

            <section className={column("context", "border-border lg:border-l")} aria-label="Context">
              {candidate ? (
                <ContextPane
                  key={candidate.id}
                  session={payload.session}
                  candidate={candidate}
                  explanation={explanations[candidate.id]}
                  onExplain={() => explain(payload, candidate.id)}
                  onCancelExplain={() => void cancelExplanation(payload.session, candidate.id).catch(onError)}
                  followUps={followUps[candidate.id] ?? []}
                  asking={asking}
                  onAsk={(q) => void ask(q)}
                  onCancelAsk={() => askRef.current?.abort()}
                  onError={onError}
                />
              ) : (
                <p className="p-6 text-sm text-muted-foreground">The Agent&apos;s reading and the wiki show here.</p>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
