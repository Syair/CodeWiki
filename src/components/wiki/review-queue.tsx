"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Check,
  Combine,
  Highlighter,
  Loader2,
  Pencil,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { ReviewQueueItem } from "@/lib/catchup/review-queue";
import { readActionResponse } from "@/lib/http/action-result";
import { pageUrl } from "@/lib/wiki/page-url";
import { TimeAgo } from "./catchup-time";

function QueueSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-10">
      <div className="mb-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

export function ReviewQueue({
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
    <QueueSection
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
    </QueueSection>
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
