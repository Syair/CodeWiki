"use client";

import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  XCircle,
  Loader2,
  Clock,
  FolderTree,
  TriangleAlert,
  X as XIcon,
  RefreshCw,
  ExternalLink,
  Terminal,
} from "lucide-react";
import type { PageType } from "@/lib/wiki/page/schema";
import { PAGE_TYPE_LABEL } from "../vocab";
import { pageFileLabel } from "@/lib/wiki/store/page-location";
import { slugPageUrl } from "@/lib/wiki/page/page-url";
import { TokenUsageBadge } from "./TokenUsageBadge";
import { RunModelBadge } from "./RunModelBadge";
import type { BatchPageState, BatchPageStatus, OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";
import { useRouter } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";
import { retryFailedBinding } from "@/lib/wiki/map-integrator/binding-client";
import { describeFailure } from "@/lib/http/action-result";

const STATUS_LABEL: Record<BatchPageStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

function StatusIcon({ status }: { status: BatchPageStatus }) {
  if (status === "running")
    return <Loader2 className="size-4 shrink-0 animate-spin text-indigo-600" />;
  if (status === "done")
    return <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />;
  if (status === "failed")
    return <XCircle className="size-4 shrink-0 text-red-600" />;
  return <Clock className="size-4 shrink-0 text-muted-foreground/60" />;
}

type Props = {
  state: OutlineStateSnapshot;
  /** The Page writing Agent can run, so a failed Page may be retried. */
  canRun: boolean;
  onCancel: () => Promise<void>;
  onRetry: (pageId: string) => Promise<void>;
  onStartOver?: () => Promise<void>;
  /** Re-run a Category pass that failed after the Pages landed. */
  onRetryCategorize?: () => Promise<void>;
};

export function BatchProgressView({
  state,
  canRun,
  onCancel,
  onRetry,
  onStartOver,
  onRetryCategorize,
}: Props) {
  const router = useRouter();
  // User's explicit focus, sticky once they click a row. Auto-pick falls
  // back to whatever is currently "active" so a fresh batch view lands on
  // running work. Derived rather than stored to avoid sync-via-effect.
  const [focusOverride, setFocusOverride] = useState<string | null>(null);
  const autoFocus =
    state.batch.find((p) => p.status === "running")?.id ??
    state.batch.find((p) => p.status === "failed")?.id ??
    state.batch.find((p) => p.status === "done")?.id ??
    state.batch[0]?.id ??
    "";
  const overrideMatchesLive =
    !!focusOverride && state.batch.some((p) => p.id === focusOverride);
  const focusedId = overrideMatchesLive ? focusOverride! : autoFocus;
  const focused =
    state.batch.find((p) => p.id === focusedId) ?? state.batch[0];
  const setFocusedId = setFocusOverride;

  const stats = {
    total: state.batch.length,
    done: state.batch.filter((p) => p.status === "done").length,
    running: state.batch.filter((p) => p.status === "running").length,
    queued: state.batch.filter((p) => p.status === "queued").length,
    failed: state.batch.filter((p) => p.status === "failed").length,
  };
  const isComplete = state.phase === "summary";
  const isCategorizing = state.phase === "categorizing";

  const goToDoneLanding = () => {
    const slug = state.doneRedirectSlug;
    router.refresh();
    if (slug) {
      const page = state.batch.find((candidate) => candidate.slug === slug);
      router.push(page?.url ?? slugPageUrl(slug));
    } else {
      router.push(PROJECT_HOME_URL);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-4 border-b border-border bg-muted/20 px-6 py-2.5">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {isComplete
            ? "Generation complete"
            : isCategorizing
              ? "Organizing wiki"
              : "Generating wiki"}
        </span>
        <ProgressBar pages={state.batch} />
        <div className="flex items-center gap-3 font-mono text-xs">
          <span className="text-emerald-700 dark:text-emerald-400">
            {stats.done} done
          </span>
          {stats.running > 0 && (
            <span className="text-indigo-700 dark:text-indigo-400">
              {stats.running} running
            </span>
          )}
          {stats.queued > 0 && (
            <span className="text-muted-foreground">{stats.queued} queued</span>
          )}
          {stats.failed > 0 && (
            <span className="text-red-700 dark:text-red-400">
              {stats.failed} failed
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-4">
          <RunModelBadge runAgent={state.runAgent} />
          <TokenUsageBadge usage={state.tokenUsage} />
          {!isComplete ? (
            <button
              onClick={() => onCancel()}
              className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs hover:bg-muted"
            >
              <XIcon className="size-3" />
              {isCategorizing ? "Cancel organizing" : "Cancel remaining"}
            </button>
          ) : (
            <>
              {onStartOver && (
                <button
                  onClick={() => void onStartOver()}
                  className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
                >
                  Plan new pages
                </button>
              )}
              <button
                onClick={goToDoneLanding}
                className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                Done — back to wiki
              </button>
            </>
          )}
        </div>
      </div>
      {isCategorizing && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-3 border-b border-indigo-200 bg-indigo-50/70 px-6 py-3 dark:border-indigo-900 dark:bg-indigo-950/30"
        >
          <Loader2 className="size-4 shrink-0 animate-spin text-indigo-600" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Organizing Categories…</p>
            <p className="truncate text-xs text-muted-foreground">
              {lastLine(state.categoryStdout) ??
                "Page writing is complete. Grouping top-level Pages and rebuilding navigation."}
            </p>
          </div>
          <ol
            aria-label="Wiki generation stages"
            className="hidden shrink-0 items-center gap-3 text-[10px] text-muted-foreground md:flex"
          >
            <li className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="size-3" />
              Pages written
            </li>
            <li aria-current="step" className="flex items-center gap-1 font-medium text-indigo-700 dark:text-indigo-400">
              <Loader2 className="size-3 animate-spin" />
              Categories
            </li>
            <li className="flex items-center gap-1">
              <Clock className="size-3" />
              Summary
            </li>
          </ol>
        </div>
      )}

      {isComplete && state.categoryError && (
        <UnshelvedNotice
          reason={state.categoryError}
          canRetry={canRun && Boolean(onRetryCategorize)}
          onRetry={onRetryCategorize}
        />
      )}

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="w-96 shrink-0 overflow-y-auto border-r border-border bg-muted/5 px-3 py-3">
          <ul className="space-y-0.5">
            {state.batch.map((p) => (
              <li key={p.id}>
                <button
                  onClick={() => setFocusedId(p.id)}
                  className={`group flex w-full items-start gap-3 rounded-md px-2.5 py-2 text-left transition-colors ${
                    p.id === focusedId
                      ? "bg-primary/10"
                      : "hover:bg-muted/60"
                  }`}
                >
                  <StatusIcon status={p.status} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span
                        className={`truncate text-sm ${
                          p.status === "queued"
                            ? "text-muted-foreground"
                            : "font-medium"
                        }`}
                      >
                        {p.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-muted-foreground">
                        {PAGE_TYPE_LABEL[p.type as PageType]}
                      </span>
                    </span>
                    <span
                      className={`mt-0.5 block truncate font-mono text-[10px] ${
                        p.status === "failed"
                          ? "text-red-700 dark:text-red-400"
                          : p.status === "running"
                            ? "text-indigo-700 dark:text-indigo-400"
                            : "text-muted-foreground"
                      }`}
                    >
                      {p.status === "running" && (lastLine(p.stdout) ?? "Starting…")}
                      {p.status === "done" && pageFileLabel(p.slug ?? "")}
                      {p.status === "failed" && truncateError(p.error)}
                      {p.status === "queued" && "Waiting in queue…"}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex min-w-0 max-w-full flex-1 flex-col overflow-y-auto overflow-x-hidden">
          {focused && (
            <FocusedPanel
              page={focused}
              canRun={canRun}
              onRetry={onRetry}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The Pages landed; their shelving didn't.
 *
 * This is a *warning*, not a failure: an unfiled Page
 * "sits at root until the next pass files it — never a broken state, just an
 * un-shelved one". The pass is the last Agent call a bootstrap run makes and so
 * the one most exposed to a provider that has gone busy, which is exactly why it
 * must not be able to hide a finished batch behind an error screen. The reason
 * is shown verbatim — it is usually the provider naming itself.
 */
function UnshelvedNotice({
  reason,
  canRetry,
  onRetry,
}: {
  reason: string;
  canRetry: boolean;
  onRetry?: () => Promise<void>;
}) {
  const [running, setRunning] = useState(false);

  const run = async () => {
    if (running || !onRetry) return;
    setRunning(true);
    try {
      await onRetry();
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      role="status"
      className="flex items-start gap-3 border-b border-amber-300 bg-amber-50/80 px-6 py-3 dark:border-amber-900 dark:bg-amber-950/30"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-amber-900 dark:text-amber-100">
          Pages are written, but not filed into Categories
        </p>
        <p className="mt-0.5 text-xs text-amber-800 dark:text-amber-200">
          They sit at the top level until a Category pass files them — nothing is
          lost. Reason: {reason}
        </p>
      </div>
      {canRetry ? (
        <button
          onClick={() => void run()}
          disabled={running}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {running ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <FolderTree className="size-3" />
          )}
          {running ? "Organizing…" : "Organize Categories"}
        </button>
      ) : null}
    </div>
  );
}

function FocusedPanel({
  page,
  canRun,
  onRetry,
}: {
  page: BatchPageState;
  canRun: boolean;
  onRetry: (pageId: string) => Promise<void>;
}) {
  const router = useRouter();
  const stdoutRef = useRef<HTMLPreElement>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (stdoutRef.current) {
      stdoutRef.current.scrollTop = stdoutRef.current.scrollHeight;
    }
  }, [page.stdout]);

  const goToPage = () => {
    if (!page.url) return;
    router.refresh();
    router.push(page.url);
  };

  const handleRetry = async () => {
    if (retrying || !canRun) return;
    setRetrying(true);
    try {
      await onRetry(page.id);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col px-8 py-6">
      <div className="mb-1 flex items-center gap-2">
        <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
          {PAGE_TYPE_LABEL[page.type as PageType]}
        </span>
        <span className="rounded bg-muted px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          {STATUS_LABEL[page.status]}
        </span>
        {page.attempts > 1 && (
          <span className="text-[10px] text-muted-foreground">
            attempt {page.attempts}
          </span>
        )}
      </div>
      <h1 className="text-2xl font-semibold tracking-tight">{page.title}</h1>

      {page.status === "done" && (
        <div className="mt-6 flex items-start gap-3 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 dark:border-emerald-900 dark:bg-emerald-950/40">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
          <div className="flex-1">
            <p className="text-sm font-medium text-emerald-900 dark:text-emerald-100">
              Generated successfully
            </p>
            <p className="mt-0.5 font-mono text-xs text-emerald-800 dark:text-emerald-200">
              {pageFileLabel(page.slug ?? "")}
            </p>
            <button
              onClick={goToPage}
              className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <ExternalLink className="size-3" />
              Open page
            </button>
          </div>
        </div>
      )}

      {page.status === "done" && page.binding && (
        <BindingNotice key={page.id} binding={page.binding} />
      )}

      {page.status === "failed" && (
        <div className="mt-6 flex items-start gap-3 rounded-md border border-red-300 bg-red-50 px-4 py-3 dark:border-red-900 dark:bg-red-950/40">
          <XCircle className="mt-0.5 size-4 shrink-0 text-red-600" />
          <div className="flex-1">
            <p className="text-sm font-medium text-red-900 dark:text-red-100">
              Generation failed
            </p>
            <p className="mt-1 text-xs text-red-800 dark:text-red-200">
              {page.error ?? "Unknown error"}
            </p>
            <button
              onClick={handleRetry}
              disabled={retrying || !canRun}
              className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {retrying ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <RefreshCw className="size-3" />
              )}
              Retry just this one
            </button>
          </div>
        </div>
      )}

      {page.status === "queued" && (
        <div className="mt-6 rounded-md border border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
          Waiting in queue. Three pages generate in parallel; the next page starts as soon as one finishes.
        </div>
      )}

      {(page.stdout || page.status === "running") && (
        <div className="mt-6 min-h-0 min-w-0 max-w-full flex-1">
          <p className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            <Terminal className="size-3" />
            Agent output
          </p>
          <pre
            ref={stdoutRef}
            className="h-full max-h-[60vh] w-full min-w-0 max-w-full overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground/80"
          >
            {page.stdout || "Waiting for agent to start…"}
            {page.status === "running" && (
              <span className="ml-1 inline-block animate-pulse">▊</span>
            )}
          </pre>
        </div>
      )}
    </div>
  );
}

/**
 * How linking a published Page to its Features went. A binding that was
 * refused leaves the Page published and the Feature's link pending, and is
 * retried here by itself: the retry writes the Feature map only.
 */
function BindingNotice({ binding }: { binding: NonNullable<BatchPageState["binding"]> }) {
  const [retrying, setRetrying] = useState(false);
  const [bound, setBound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (binding.state === "bound" || bound) {
    return (
      <p className="mt-3 text-xs text-muted-foreground">
        Linked to its Feature in the Feature map.
      </p>
    );
  }

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    setError(null);
    try {
      for (const id of binding.retry) {
        const result = await retryFailedBinding(id);
        if (!result.ok) {
          setError(describeFailure(result, "Binding"));
          return;
        }
      }
      setBound(true);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      className="mt-3 flex items-start gap-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-900 dark:bg-amber-950/40"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
      <div className="flex-1">
        <p className="text-sm font-medium text-amber-900 dark:text-amber-100">
          Not linked to its Feature yet
        </p>
        <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">
          {error ?? binding.message}
        </p>
        {binding.retry.length > 0 && (
          <button
            onClick={retry}
            disabled={retrying}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-amber-400 px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-800 dark:text-amber-100 dark:hover:bg-amber-900/40"
          >
            {retrying ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
            Retry binding
          </button>
        )}
      </div>
    </div>
  );
}

function ProgressBar({ pages }: { pages: BatchPageState[] }) {
  return (
    <div className="flex h-1.5 max-w-md flex-1 overflow-hidden rounded-full bg-muted">
      {pages.map((p) => (
        <div
          key={p.id}
          className={`flex-1 ${
            p.status === "done"
              ? "bg-emerald-500"
              : p.status === "failed"
                ? "bg-red-500"
                : p.status === "running"
                  ? "bg-indigo-500"
                  : "bg-transparent"
          } border-r border-background last:border-r-0`}
        />
      ))}
    </div>
  );
}

function lastLine(stdout: string): string | null {
  if (!stdout) return null;
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

function truncateError(err: string | undefined): string {
  if (!err) return "Failed";
  const first = err.split("\n")[0];
  return first.length > 80 ? first.slice(0, 80) + "…" : first;
}
