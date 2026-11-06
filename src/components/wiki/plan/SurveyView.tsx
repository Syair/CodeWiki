"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Loader2, FileText } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OutlineProgressCard } from "./OutlineProgressCard";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

type Props = {
  state: OutlineStateSnapshot;
  /**
   * When true, collapse to a "View survey" expander instead of taking the
   * full pane. Set during the review phase so the survey doesn't shape
   * review judgments by default — ADR-0011 §"Loading UX is progressive".
   */
  collapsibleDefault?: boolean;
};

export function SurveyView({ state, collapsibleDefault = false }: Props) {
  const [open, setOpen] = useState(!collapsibleDefault);
  const isSurveying = state.phase === "surveying";
  const isOutlining = state.phase === "outlining";

  if (collapsibleDefault) {
    return (
      <details
        className="mx-auto mt-4 max-w-3xl rounded-md border border-border bg-muted/20 px-4 py-2"
        open={open}
        onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground">
          {open ? (
            <ChevronDown className="size-3" />
          ) : (
            <ChevronRight className="size-3" />
          )}
          <FileText className="size-3" />
          View survey
          <span className="font-mono text-[10px] text-muted-foreground/60">
            ({(state.surveyMarkdown.length / 1024).toFixed(1)}KB)
          </span>
        </summary>
        <div className="mt-3 max-h-72 overflow-y-auto pr-2">
          <MarkdownBody source={state.surveyMarkdown} />
        </div>
      </details>
    );
  }

  return (
    <div className="mx-auto max-w-3xl px-8 pb-24 pt-10">
      <div className="mb-3 flex items-center gap-2">
        <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
          {isSurveying ? "Survey pass" : "Outline pass"}
        </span>
        {(isSurveying || isOutlining) && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            {isSurveying
              ? "Reading the codebase…"
              : "Proposing pages from the survey…"}
          </span>
        )}
      </div>
      <h1 className="text-3xl font-semibold tracking-tight">
        {isSurveying
          ? "Surveying your codebase"
          : isOutlining
            ? "Proposing pages"
            : "Survey"}
      </h1>
      <p className="mt-3 text-sm text-muted-foreground">
        {isSurveying &&
          "The agent is reading your code and writing a survey. The proposed pages will appear when this finishes."}
        {isOutlining &&
          "The survey is done. The agent is drafting page proposals; this can take a while on large repositories."}
        {!isSurveying &&
          !isOutlining &&
          "The survey the agent wrote about this codebase."}
      </p>

      {isOutlining ? <OutlineProgressCard state={state} /> : null}

      {state.surveyMarkdown ? (
        <div className="prose-content mt-8">
          <MarkdownBody source={state.surveyMarkdown} />
        </div>
      ) : (
        <div className="mt-12 flex items-center gap-2 rounded-md border border-border bg-muted/30 px-4 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Waiting for the survey agent to produce its first line of output…
        </div>
      )}

      {isOutlining && state.outlineStdout && (
        <div className="mt-8">
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Outline agent · pass {state.outlineAttempt}
          </p>
          <pre className="max-h-48 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground/80">
            {state.outlineStdout}
          </pre>
        </div>
      )}
    </div>
  );
}

function MarkdownBody({ source }: { source: string }) {
  return (
    <article className="prose prose-sm dark:prose-invert max-w-none [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:font-semibold [&_p]:my-2 [&_p]:leading-relaxed [&_ul]:my-2 [&_ul]:ml-5 [&_ul]:list-disc [&_ol]:my-2 [&_ol]:ml-5 [&_ol]:list-decimal [&_li]:my-1 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{source}</ReactMarkdown>
    </article>
  );
}
