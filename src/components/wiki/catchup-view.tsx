"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  EyeOff,
  FileQuestion,
  GitCommitHorizontal,
  Loader2,
  Sparkles,
} from "lucide-react";
import type { LoadedCatchup } from "@/lib/catchup/load";
import type { AffectedPage } from "@/lib/catchup/compute";
import type { RefStatus } from "@/lib/drift";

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

const TYPE_LABEL: Record<string, string> = {
  flow: "Flow",
  overview: "Overview",
  module: "Module",
  glossary: "Glossary",
};

/**
 * Monday catch-up (ADR-0012): what changed in the codebase since the user last
 * marked the wiki reviewed. Affected pages are where their mental model may be
 * out of date; blind spots are changed code no page covers at all. "Mark as
 * caught up" advances the personal baseline to the current HEAD.
 */
export function CatchupView({ report }: { report: LoadedCatchup }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);

  const blindSpotFileCount = report.blindSpots.reduce(
    (n, g) => n + g.files.length,
    0,
  );

  const markCaughtUp = async () => {
    if (marking) return;
    setMarking(true);
    setMarkError(null);
    try {
      const res = await fetch("/api/catchup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "mark-reviewed" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setMarkError(body.error ?? "Failed to mark caught up");
        return;
      }
      startTransition(() => router.refresh());
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : String(err));
    } finally {
      setMarking(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-8 pb-24 pt-10">
        <div className="mb-2 flex items-center gap-2">
          <CalendarClock className="size-4 text-muted-foreground" />
          <span className="font-mono text-xs text-muted-foreground">
            since you last looked
          </span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Catch up</h1>

        {report.noBaseline ? (
          <NoBaseline marking={marking} onMark={markCaughtUp} error={markError} />
        ) : (
          <>
            <p className="mt-3 text-sm text-muted-foreground">
              {report.commitCount} commit{report.commitCount === 1 ? "" : "s"} and{" "}
              {report.changedFileCount} changed file
              {report.changedFileCount === 1 ? "" : "s"} since{" "}
              <span className="font-mono">{report.sinceSha}</span>
              {report.baselineSource === "modal-sha" && (
                <> (when this wiki was generated)</>
              )}
              {report.lastReviewedAt && report.baselineSource === "marker" && (
                <> · last caught up {relativeTime(report.lastReviewedAt)}</>
              )}
              .
            </p>

            <div className="mt-6 flex flex-wrap items-center gap-3">
              <Stat
                icon={<GitCommitHorizontal className="size-3.5" />}
                label="commits"
                value={report.commitCount}
              />
              <Stat
                icon={<FileQuestion className="size-3.5" />}
                label="pages affected"
                value={report.affectedPages.length}
              />
              <Stat
                icon={<EyeOff className="size-3.5" />}
                label="blind spots"
                value={blindSpotFileCount}
              />
              {report.agentGrown.length > 0 && (
                <Stat
                  icon={<Sparkles className="size-3.5" />}
                  label="grown by agents"
                  value={report.agentGrown.length}
                />
              )}
              <span className="flex-1" />
              <MarkButton
                marking={marking}
                onMark={markCaughtUp}
                disabled={report.changedFileCount === 0}
                label="Mark as caught up"
                title="Advance your baseline to the current HEAD. The next visit shows only what changes after this point."
              />
            </div>
            {markError && (
              <p className="mt-2 flex items-center gap-1.5 text-xs text-rose-800 dark:text-rose-200">
                <AlertTriangle className="size-3" />
                {markError}
              </p>
            )}

            {report.agentGrown.length > 0 && (
              <Section
                title="Grown by agents"
                hint="Pages an agent generated to fill gaps since your baseline — review what it added."
              >
                <ul className="space-y-2">
                  {report.agentGrown.map((p) => (
                    <li
                      key={p.slug}
                      className="flex items-center gap-3 rounded-lg border border-border bg-background px-4 py-3"
                    >
                      <Sparkles className="size-3.5 shrink-0 text-indigo-500" />
                      <Link
                        href={`/wiki/${p.slug}`}
                        className="min-w-0 flex-1 truncate text-sm font-medium hover:underline"
                      >
                        {p.title}
                      </Link>
                      <span className="shrink-0 rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                        agent
                      </span>
                      {p.generatedAt && (
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {relativeTime(p.generatedAt)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {report.changedFileCount === 0 ? (
              <p className="mt-10 rounded-lg border border-border bg-muted/30 px-4 py-6 text-center text-sm text-muted-foreground">
                Nothing has changed since your baseline. You&apos;re all caught
                up.
              </p>
            ) : (
              <>
                <Section
                  title="Affected pages"
                  hint="Pages that cite code which changed — your understanding here may be out of date."
                >
                  {report.affectedPages.length === 0 ? (
                    <Empty>No documented page cites any of the changed files.</Empty>
                  ) : (
                    <ul className="space-y-2">
                      {report.affectedPages.map((p) => (
                        <AffectedRow key={p.slug} page={p} />
                      ))}
                    </ul>
                  )}
                </Section>

                <Section
                  title="Blind spots"
                  hint="Changed files no page covers at all — the gaps in your mental model."
                >
                  {blindSpotFileCount === 0 ? (
                    <Empty>Every changed file is cited by at least one page.</Empty>
                  ) : (
                    <div className="space-y-4">
                      {report.blindSpots.map((group) => (
                        <div key={group.dir}>
                          <p className="mb-1.5 font-mono text-xs text-muted-foreground">
                            {group.dir === "." ? "(repo root)" : `${group.dir}/`}
                          </p>
                          <ul className="space-y-1">
                            {group.files.map((f) => (
                              <li
                                key={f}
                                className="flex items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5"
                              >
                                <EyeOff className="size-3 shrink-0 text-muted-foreground" />
                                <Link
                                  href={`/api/source?path=${encodeURIComponent(f)}`}
                                  className="truncate font-mono text-xs hover:underline"
                                  title={f}
                                >
                                  {f}
                                </Link>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                      {report.blindSpotsTruncated > 0 && (
                        <p className="text-xs text-muted-foreground">
                          + {report.blindSpotsTruncated} more changed file
                          {report.blindSpotsTruncated === 1 ? "" : "s"} not shown.
                        </p>
                      )}
                    </div>
                  )}
                </Section>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Stat({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
}) {
  return (
    <span className="flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-xs font-medium text-muted-foreground">
      {icon}
      <span className="font-semibold text-foreground">{value}</span> {label}
    </span>
  );
}

function MarkButton({
  marking,
  onMark,
  disabled,
  label,
  title,
}: {
  marking: boolean;
  onMark: () => void;
  disabled?: boolean;
  label: string;
  title?: string;
}) {
  return (
    <button
      onClick={onMark}
      disabled={marking || disabled}
      title={title}
      className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {marking ? (
        <Loader2 className="size-3 animate-spin" />
      ) : (
        <Check className="size-3" />
      )}
      {label}
    </button>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mt-10">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <p className="mb-4 mt-1 text-sm text-muted-foreground">{hint}</p>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-lg border border-border bg-muted/30 px-4 py-4 text-sm text-muted-foreground">
      {children}
    </p>
  );
}

function AffectedRow({ page }: { page: AffectedPage }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className={`size-2 shrink-0 rounded-full ${STATE_DOT[page.driftState]}`} />
        <div className="min-w-0 flex-1">
          <Link
            href={`/wiki/${page.slug}`}
            className="text-sm font-medium hover:underline"
          >
            {page.title}
          </Link>
          <p className="font-mono text-[11px] text-muted-foreground">
            {TYPE_LABEL[page.type] ?? page.type}
          </p>
        </div>
        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATE_BADGE[page.driftState]}`}
        >
          {page.driftState}
        </span>
        <button
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {page.changedRefs.length} changed file
          {page.changedRefs.length === 1 ? "" : "s"}
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      </div>
      {expanded && (
        <ul className="mt-3 space-y-1 border-t border-border pt-3">
          {page.changedRefs.map((f) => (
            <li key={f}>
              <Link
                href={`/api/source?path=${encodeURIComponent(f)}&from=${page.slug}`}
                className="font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {f}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function NoBaseline({
  marking,
  onMark,
  error,
}: {
  marking: boolean;
  onMark: () => void;
  error: string | null;
}) {
  return (
    <div className="mt-6">
      <p className="text-sm text-muted-foreground">
        No baseline yet. Set one to start tracking what changes between your
        visits — the catch-up view then shows every commit and changed file
        since, and which of your pages they touch.
      </p>
      <div className="mt-4">
        <MarkButton
          marking={marking}
          onMark={onMark}
          label="Set baseline to current HEAD"
          title="Records the current commit as your starting point. From here on, Catch up lists every commit and changed file since."
        />
      </div>
      {error && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="size-3" />
          {error}
        </p>
      )}
    </div>
  );
}

/** Coarse "3 days ago"-style relative time; good enough for a caught-up stamp. */
function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "recently";
  const secs = Math.max(0, (Date.now() - then) / 1000);
  const units: [number, string][] = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    const n = Math.floor(secs / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
}
