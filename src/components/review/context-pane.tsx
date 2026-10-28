"use client";

/**
 * The right column: the Agent's explanation of the candidate, the Pages that
 * described it at the snapshot's wiki version, and follow-up questions. Every
 * location the Agent cites carries CodeWiki's check; an unverified one is
 * shown as such, never hidden.
 */

import { useEffect, useRef, useState } from "react";
import { BookOpen, Loader2, RotateCcw, SendHorizontal, Sparkles, Square } from "lucide-react";
import type { ReviewCandidate } from "@/lib/review/types";
import type { ReviewAgentRun, ReviewEvidenceRef, ReviewWikiWire } from "@/lib/review/wire";
import { fetchWiki } from "./review-client";
import { statusLabel, type ExplanationState, type FollowUp } from "./review-state";

const TONE = {
  changed: "text-amber-800 dark:text-amber-300",
  unknown: "text-muted-foreground italic",
  quiet: "text-muted-foreground",
} as const;

/** A Page passage with its MDX components read as plain text: Citations as markers, CrossLinks as the Page's name. */
const plainPassage = (text: string) =>
  text
    .replace(/<Citation\b([\s\S]*?)\/?>/g, (_, attrs: string) => {
      const path = /path\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? "?";
      const symbol = /symbol\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      return `[${symbol ? `${path}#${symbol}` : path}]`;
    })
    .replace(/<CrossLink\b([\s\S]*?)\/>/g, (_, attrs: string) => /page\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? "another Page");

function RefList({ refs }: { refs: readonly ReviewEvidenceRef[] }) {
  if (!refs.length) return <p className="text-muted-foreground">None given.</p>;
  return (
    <ul className="space-y-1">
      {refs.map((r, i) => (
        <li key={i}>
          <span className={`font-mono ${r.verified ? "" : "line-through decoration-muted-foreground/60"}`}>
            {r.kind === "code" ? `${r.path}:${r.lines[0]}-${r.lines[1]} (${r.side})` : `Page ${r.slug}`}
          </span>{" "}
          {!r.verified && <span className="rounded bg-red-500/10 px-1 text-[10px] text-red-800 dark:text-red-300">unverified: {r.problem}</span>}
          <div className="text-muted-foreground">{r.note}</div>
        </li>
      ))}
    </ul>
  );
}

function RunLine({ run }: { run: ReviewAgentRun }) {
  const channel = { api: "repository tools", mcp: "Live endpoint read tools", none: "no tools (degraded)" }[run.channel];
  return (
    <details className="text-[11px] text-muted-foreground">
      <summary className="cursor-pointer">
        {run.agent.id}
        {run.agent.model ? ` · ${run.agent.model}` : ""} · {channel} · {(run.ms / 1000).toFixed(1)} s
        {run.tools ? ` · ${run.tools.length} tool calls` : ""}
      </summary>
      {run.tools === null ? (
        <p className="mt-1">This Agent&apos;s tool calls are not visible to CodeWiki. It read the snapshot at {run.revision.slice(0, 8)}.</p>
      ) : (
        <ol className="mt-1 list-decimal space-y-0.5 pl-5 font-mono break-all" aria-label={`Tool calls at ${run.revision.slice(0, 8)}`}>
          {run.tools.map((t, i) => (
            <li key={i}>
              {t.name}({t.args}) → {t.outcome}
              {t.truncated ? " (partial)" : ""}
              {t.read.length ? ` read ${t.read.map((r) => `${r.path}:${r.lines[0]}-${r.lines[1]}`).join(", ")}` : ""}
            </li>
          ))}
        </ol>
      )}
      {run.usage && (
        <p className="mt-1">
          {run.usage.inputTokens} input · {run.usage.outputTokens} output tokens
          {run.usage.cachedInputTokens ? ` · ${run.usage.cachedInputTokens} cached` : ""}
        </p>
      )}
    </details>
  );
}

function Explanation({ state, onExplain, onCancel }: { state: ExplanationState | undefined; onExplain(): void; onCancel(): void }) {
  if (!state) {
    return (
      <button type="button" onClick={onExplain} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted">
        <Sparkles className="size-3.5" /> Explain this candidate
      </button>
    );
  }
  if (state.status === "running") {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
        <Loader2 className="size-3.5 animate-spin" /> The Agent is reading the snapshot…
        <button type="button" onClick={onCancel} className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 hover:bg-muted">
          <Square className="size-3" /> Cancel
        </button>
      </div>
    );
  }
  if (state.status === "failed") {
    return (
      <div className="space-y-2 text-xs">
        <p className="text-destructive">{state.cancelled ? "Cancelled." : state.message}</p>
        <button type="button" onClick={onExplain} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 hover:bg-muted">
          <RotateCcw className="size-3.5" /> Try again
        </button>
        <RunLine run={state} />
      </div>
    );
  }
  return (
    <div className="space-y-2 text-xs" aria-live="polite">
      {state.verdict === "concrete-question" ? (
        <p className="rounded-md border border-primary/30 bg-primary/[0.06] px-2.5 py-2 font-medium">{state.question}</p>
      ) : (
        <p className="text-muted-foreground">No concrete question yet.</p>
      )}
      <p>{state.impact}</p>
      <div>
        <h4 className="font-semibold">Points towards a problem</h4>
        <RefList refs={state.supporting} />
      </div>
      <div>
        <h4 className="font-semibold">Points against one</h4>
        <RefList refs={state.against} />
      </div>
      {state.unknowns.length > 0 && (
        <div>
          <h4 className="font-semibold">Not established</h4>
          <ul className="list-disc pl-4 text-muted-foreground">
            {state.unknowns.map((u, i) => (
              <li key={i}>{u}</li>
            ))}
          </ul>
        </div>
      )}
      <RunLine run={state} />
    </div>
  );
}

function WikiPages({ session, candidate, onError }: { session: string; candidate: ReviewCandidate; onError(err: unknown): void }) {
  const [wiki, setWiki] = useState<{ id: string; value: ReviewWikiWire | null; error: string | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchWiki(session, candidate.id, controller.signal).then(
      (value) => setWiki({ id: candidate.id, value, error: null }),
      (err: unknown) => {
        if (controller.signal.aborted) return;
        onError(err);
        setWiki({ id: candidate.id, value: null, error: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, candidate.id]);
  if (!wiki || wiki.id !== candidate.id) return <p className="text-xs text-muted-foreground">Loading Pages…</p>;
  if (wiki.error) return <p className="text-xs text-destructive">{wiki.error}</p>;
  const pages = wiki.value?.pages ?? [];
  if (!pages.length) return <p className="text-xs text-muted-foreground">No Page at the snapshot wiki cites this file.</p>;
  return (
    <ul className="space-y-3">
      {pages.map((page) => (
        <li key={page.slug} className="rounded-md border border-border p-2.5 text-xs">
          <div className="flex items-start gap-2">
            <BookOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{page.title}</div>
              <div className="text-[10px] text-muted-foreground">
                {page.why === "shared-page" ? "Listed this candidate (Shared Page)" : "Cites the candidate's file"} · {page.slug}
              </div>
            </div>
          </div>
          {page.passages.length > 0 && (
            <blockquote className="mt-2 border-l-2 border-border pl-2 whitespace-pre-wrap text-muted-foreground">{plainPassage(page.passages.join("\n\n"))}</blockquote>
          )}
          <ul className="mt-2 space-y-0.5">
            {page.references.map((r) => {
              const label = statusLabel(r.status);
              return (
                <li key={r.key} className="flex flex-wrap gap-x-2">
                  <span className="font-mono">{r.key}</span>
                  <span className="text-[10px] text-muted-foreground">{r.role}</span>
                  <span className={`text-[10px] ${TONE[label.tone]}`}>{label.text}</span>
                </li>
              );
            })}
          </ul>
          <details className="mt-2">
            <summary className="cursor-pointer text-[11px] text-muted-foreground">
              Whole Page{page.bodyTruncated ? " (cut)" : ""}
            </summary>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Page Lag: {page.lag.text}
              {page.lag.basis ? ` (on ${page.lag.basis}, your clone's trunk, not the snapshot)` : ""}
            </p>
            <div className="mt-1 max-h-80 overflow-y-auto whitespace-pre-wrap text-muted-foreground">{plainPassage(page.body)}</div>
          </details>
        </li>
      ))}
    </ul>
  );
}

function FollowUps({ followUps, pending, onAsk, onCancel }: { followUps: readonly FollowUp[]; pending: boolean; onAsk(q: string): void; onCancel(): void }) {
  const [question, setQuestion] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => endRef.current?.scrollIntoView({ block: "nearest" }), [followUps.length]);
  const submit = () => {
    const q = question.trim();
    if (!q || pending) return;
    setQuestion("");
    onAsk(q);
  };
  return (
    <div className="space-y-3 text-xs">
      {followUps.map((f) => (
        <div key={f.key} className="space-y-1">
          <p className="font-medium">{f.question}</p>
          {f.error ? (
            <p className="text-destructive">{f.error}</p>
          ) : !f.answer ? (
            <p className="flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="size-3 animate-spin" /> Reading…
            </p>
          ) : f.answer.status === "failed" ? (
            <p className="text-destructive">{f.answer.cancelled ? "Cancelled." : f.answer.message}</p>
          ) : (
            <>
              <p className="whitespace-pre-wrap">{f.answer.answer}</p>
              {f.answer.evidence.length > 0 && <RefList refs={f.answer.evidence} />}
              {f.answer.unknowns.length > 0 && <p className="text-muted-foreground">Not established: {f.answer.unknowns.join("; ")}</p>}
            </>
          )}
          {f.answer && <RunLine run={f.answer} />}
        </div>
      ))}
      <div ref={endRef} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex items-end gap-2 rounded-md border border-border px-2 py-1.5"
      >
        <textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          rows={2}
          aria-label="Ask about this candidate"
          placeholder="Ask about this candidate…"
          className="min-w-0 flex-1 resize-none bg-transparent outline-none placeholder:text-muted-foreground"
        />
        {pending ? (
          <button type="button" onClick={onCancel} aria-label="Cancel the question" className="rounded p-1 hover:bg-muted">
            <Square className="size-4" />
          </button>
        ) : (
          <button type="submit" aria-label="Ask" disabled={!question.trim()} className="rounded p-1 hover:bg-muted disabled:opacity-40">
            <SendHorizontal className="size-4" />
          </button>
        )}
      </form>
    </div>
  );
}

export function ContextPane(props: {
  session: string;
  candidate: ReviewCandidate;
  explanation: ExplanationState | undefined;
  onExplain(): void;
  onCancelExplain(): void;
  followUps: readonly FollowUp[];
  asking: boolean;
  onAsk(question: string): void;
  onCancelAsk(): void;
  onError(err: unknown): void;
}) {
  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-3">
      <section aria-label="Explanation">
        <h3 className="mb-2 text-xs font-semibold">Agent&apos;s reading</h3>
        <Explanation state={props.explanation} onExplain={props.onExplain} onCancel={props.onCancelExplain} />
      </section>
      <section aria-label="Wiki context">
        <h3 className="mb-2 text-xs font-semibold">Wiki at the snapshot</h3>
        <WikiPages session={props.session} candidate={props.candidate} onError={props.onError} />
      </section>
      <section aria-label="Follow-up">
        <h3 className="mb-2 text-xs font-semibold">Ask about it</h3>
        <FollowUps followUps={props.followUps} pending={props.asking} onAsk={props.onAsk} onCancel={props.onCancelAsk} />
      </section>
    </div>
  );
}
