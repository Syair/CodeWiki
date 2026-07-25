"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  Combine,
  EyeOff,
  FileQuestion,
  GitCommitHorizontal,
  Highlighter,
  Inbox,
  Loader2,
  Pencil,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { LoadedCatchup } from "@/lib/catchup/load";
import type { AffectedPage } from "@/lib/catchup/compute";
import type { ReviewQueueItem } from "@/lib/catchup/review-queue";
import { readActionResponse } from "@/lib/http/action-result";
import { PAGE_TYPE_LABEL, STATE_BADGE, STATE_DOT } from "./vocab";
import { pageUrl } from "@/lib/wiki/page-url";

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
      const result = await readActionResponse(res);
      if (!result.ok) {
        setMarkError(result.error);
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
                <> · last caught up <TimeAgo iso={report.lastReviewedAt} /></>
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
              {report.reviewQueue.length > 0 && (
                <Stat
                  icon={<Inbox className="size-3.5" />}
                  label="to review"
                  value={report.reviewQueue.length}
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

            <ReviewQueue items={report.reviewQueue} onChanged={() => startTransition(() => router.refresh())} />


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
            href={pageUrl(page)}
            className="text-sm font-medium hover:underline"
          >
            {page.title}
          </Link>
          <p className="font-mono text-[11px] text-muted-foreground">
            {PAGE_TYPE_LABEL[page.type]}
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

/**
 * Review queue (ADR-0021): the interactive form of catch-up's grown-by-agents
 * band. Ungated additive growth (`agent-expand` and `selection` pages) awaiting
 * per-page review, grouped by provenance — agent-grown first ("while you were
 * away"), then your own selection-expands. Each card offers accept / open /
 * merge / discard.
 */
function ReviewQueue({
  items,
  onChanged,
}: {
  items: ReviewQueueItem[];
  onChanged: () => void;
}) {
  if (items.length === 0) return null;
  // Direct authoring (ADR-0027) joins the agent-grown band: both are pages an
  // agent grew without a gate while the user wasn't looking.
  const agent = items.filter(
    (i) => i.provenance === "agent-expand" || i.provenance === "direct",
  );
  const selection = items.filter((i) => i.provenance === "selection");
  return (
    <Section
      title="Review queue"
      hint="Pages grown without a review gate since your baseline. Accept what's good, open to edit, send duplicates to Consolidate, or discard. “Mark as caught up” accepts the whole queue."
    >
      {agent.length > 0 && (
        <QueueGroup
          label="Grown by agents while you were away"
          icon={<Sparkles className="size-3.5 text-indigo-500" />}
          items={agent}
          onChanged={onChanged}
        />
      )}
      {selection.length > 0 && (
        <QueueGroup
          label="Grown from your selections (never approved)"
          icon={<Highlighter className="size-3.5 text-sky-500" />}
          items={selection}
          onChanged={onChanged}
        />
      )}
    </Section>
  );
}

function QueueGroup({
  label,
  icon,
  items,
  onChanged,
}: {
  label: string;
  icon: React.ReactNode;
  items: ReviewQueueItem[];
  onChanged: () => void;
}) {
  return (
    <div className="mb-5 last:mb-0">
      <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon}
        {label}
        <span className="text-muted-foreground/60">· {items.length}</span>
      </p>
      <ul className="space-y-2">
        {items.map((item) => (
          <QueueCard key={item.slug} item={item} onChanged={onChanged} />
        ))}
      </ul>
    </div>
  );
}

type ConfirmState = { inboundTitles: string[]; childCount: number } | null;

function QueueCard({
  item,
  onChanged,
}: {
  item: ReviewQueueItem;
  onChanged: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<null | "accept" | "discard">(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [error, setError] = useState<string | null>(null);

  // Pages without an immutable id can't be tracked in the per-user reviewed-set,
  // so accept can't dismiss them; discard still works (it keys off id too, so
  // gate both on a present id and fall back to "open" only).
  const trackable = Boolean(item.id);

  const post = (body: Record<string, unknown>) =>
    fetch("/api/catchup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const accept = async () => {
    if (busy || !item.id) return;
    setBusy("accept");
    setError(null);
    try {
      const result = await readActionResponse(await post({ op: "accept", pageId: item.id }));
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const discard = async (force: boolean) => {
    if (busy || !item.id) return;
    setBusy("discard");
    setError(null);
    try {
      const result = await readActionResponse<{
        needsConfirm?: boolean;
        inboundTitles?: string[];
        childCount?: number;
      }>(await post({ op: "discard", pageId: item.id, force }));
      // A 200 with needsConfirm is the warn-before-breaking-links path (not an
      // HTTP error) — surface the confirmation instead of completing.
      if (result.ok && result.data?.needsConfirm) {
        setConfirm({
          inboundTitles: result.data.inboundTitles ?? [],
          childCount: result.data.childCount ?? 0,
        });
        return;
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  // Merge is a handoff to the gated consolidation surface (ADR-0021) — never an
  // inline merge here. Carry the page id so that surface can focus it.
  const merge = () => {
    const q = item.id ? `?focus=${encodeURIComponent(item.id)}` : "";
    router.push(`/wiki/consolidate${q}`);
  };

  return (
    <li className="rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <Link
            href={pageUrl(item)}
            className="text-sm font-medium hover:underline"
          >
            {item.title}
          </Link>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            {item.parentTitle && <span>deepens {item.parentTitle}</span>}
            {item.parentTitle && item.generatedAt && <span>·</span>}
            {item.generatedAt && (
              <span>
                <TimeAgo iso={item.generatedAt} />
              </span>
            )}
          </p>
          {item.excerpt && (
            <p className="mt-1 line-clamp-2 text-xs text-muted-foreground/90">
              {item.excerpt}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <CardAction
            onClick={accept}
            disabled={!trackable || busy !== null}
            busy={busy === "accept"}
            icon={<Check className="size-3.5" />}
            label="Accept"
            title={
              trackable
                ? "Dismiss from your queue — marks it reviewed"
                : "This page has no id yet, so it can't be marked reviewed"
            }
          />
          <CardAction
            href={pageUrl(item)}
            icon={<Pencil className="size-3.5" />}
            label="Open"
            title="Open the page to read or edit it"
          />
          <CardAction
            onClick={merge}
            icon={<Combine className="size-3.5" />}
            label="Merge"
            title="Looks like a duplicate? Send to Consolidate to merge it"
          />
          <CardAction
            onClick={() => discard(false)}
            disabled={!trackable || busy !== null}
            busy={busy === "discard"}
            icon={<Trash2 className="size-3.5" />}
            label="Discard"
            title={
              trackable
                ? "Delete this page (git is the undo)"
                : "This page has no id yet, so it can't be discarded here"
            }
            danger
          />
        </div>
      </div>

      {confirm && (
        <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          <p className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-3.5 shrink-0" />
            {confirm.inboundTitles.length} page
            {confirm.inboundTitles.length === 1 ? "" : "s"} link here and will
            show broken if you discard.
          </p>
          <p className="mt-1 text-amber-800 dark:text-amber-200/90">
            Linked from: {confirm.inboundTitles.join(", ")}.
            {confirm.childCount > 0 &&
              ` ${confirm.childCount} sub-page${confirm.childCount === 1 ? "" : "s"} will move up one level.`}{" "}
            Consider Merge instead to keep those links alive.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              onClick={() => discard(true)}
              disabled={busy !== null}
              className="rounded bg-rose-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50"
            >
              Discard anyway
            </button>
            <button
              onClick={merge}
              className="rounded border border-amber-400 px-2 py-1 text-[11px] font-medium hover:bg-amber-100 dark:border-amber-700 dark:hover:bg-amber-900/40"
            >
              Merge instead
            </button>
            <button
              onClick={() => setConfirm(null)}
              className="rounded px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-900/40"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="size-3" />
          {error}
        </p>
      )}
    </li>
  );
}

function CardAction({
  onClick,
  href,
  disabled,
  busy,
  icon,
  label,
  title,
  danger,
}: {
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  busy?: boolean;
  icon: React.ReactNode;
  label: string;
  title?: string;
  danger?: boolean;
}) {
  const cls = `flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
    danger
      ? "text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-950/40"
      : "text-muted-foreground hover:bg-muted hover:text-foreground"
  }`;
  if (href) {
    return (
      <Link href={href} title={title} className={cls}>
        {icon}
        {label}
      </Link>
    );
  }
  return (
    <button onClick={onClick} disabled={disabled} title={title} className={cls}>
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {label}
    </button>
  );
}

/**
 * Coarse "3 days ago"-style relative time; good enough for a caught-up stamp.
 * `now` is a parameter, not a `Date.now()` call: this view is server-rendered,
 * and a clock read during SSR disagrees with the one at hydration whenever the
 * few hundred milliseconds between them straddle a minute/hour/day boundary.
 */
export function relativeTime(iso: string, now: number): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "recently";
  const secs = Math.max(0, (now - then) / 1000);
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

/**
 * The clock-free rendering of a stamp: the calendar date straight out of the
 * ISO string, so it is byte-identical on the server and at hydration. No
 * `toLocaleDateString` — that reads the runtime's locale and timezone, which is
 * the same mismatch by another route.
 */
export function absoluteTime(iso: string): string {
  const day = iso.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "recently";
}

/**
 * `Date.now()`, but only after mount — `null` through SSR *and* the hydration
 * render, so both sides agree and React never discards the server HTML.
 */
function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the clock is client-only
    setNow(Date.now());
  }, []);
  return now;
}

/**
 * A timestamp that renders as the absolute date on the server and upgrades to
 * the relative phrasing once mounted.
 */
function TimeAgo({ iso }: { iso: string }) {
  const now = useNow();
  return (
    <time dateTime={iso}>
      {now === null ? absoluteTime(iso) : relativeTime(iso, now)}
    </time>
  );
}
