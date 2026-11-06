"use client";

import { useEffect, useRef } from "react";
import { AlertCircle, CheckCircle2, Loader2, Terminal } from "lucide-react";
import type { GenProgress } from "@/lib/wiki/generation/gen-events";
import { GEN_PHASE_LABEL } from "./vocab";
import { AgentModelBadge } from "./agent-model-control";

/**
 * The progress body both generation modals show while a run streams: status
 * card (phase label, attempt count, error, validation errors), then the live
 * agent stdout with autoscroll. `doneExtra` renders inside the status card on
 * success — the generate modal uses it for the result URL and the auto-filed
 * hint (ADR-0015).
 */
export function GenerationProgress({
  progress,
  doneExtra,
}: {
  progress: GenProgress;
  doneExtra?: React.ReactNode;
}) {
  const stdoutRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (stdoutRef.current) {
      stdoutRef.current.scrollTop = stdoutRef.current.scrollHeight;
    }
  }, [progress.stdout]);

  const isError = progress.phase === "error";
  const isDone = progress.phase === "done";

  return (
    <div className="space-y-4 p-5">
      <div
        className={`flex items-start gap-3 rounded-md border px-3 py-2 ${
          isError
            ? "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40"
            : isDone
              ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40"
              : "border-border bg-muted/30"
        }`}
      >
        <span className="mt-0.5">
          {isError ? (
            <AlertCircle className="size-4 text-red-600 dark:text-red-400" />
          ) : isDone ? (
            <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          )}
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p
            className={
              isError
                ? "font-medium text-red-900 dark:text-red-100"
                : isDone
                  ? "font-medium text-emerald-900 dark:text-emerald-100"
                  : "font-medium"
            }
          >
            {GEN_PHASE_LABEL[progress.phase]}
            {progress.attempts > 1 && (
              <span className="ml-2 text-xs text-muted-foreground">
                (attempt {progress.attempts})
              </span>
            )}
          </p>
          {progress.runAgent ? (
            <AgentModelBadge
              agentId={progress.runAgent.id}
              model={progress.runAgent.model}
              effort={progress.runAgent.effort}
              prefix="Run"
              className="mt-2"
            />
          ) : null}
          {progress.errorMessage && (
            <p className="mt-1 text-xs text-red-800 dark:text-red-200">
              {progress.errorMessage}
            </p>
          )}
          {isDone && doneExtra}
          {progress.validationErrors.length > 0 && !isDone && (
            <ul className="mt-2 space-y-0.5 text-xs">
              {progress.validationErrors.map((e, i) => (
                <li key={i} className="text-amber-800 dark:text-amber-200">
                  · {e}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div>
        <p className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          <Terminal className="size-3" />
          Agent output
        </p>
        <pre
          ref={stdoutRef}
          className="h-64 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground/80"
        >
          {progress.stdout || (
            <span className="text-muted-foreground">Waiting for output…</span>
          )}
        </pre>
      </div>
    </div>
  );
}
