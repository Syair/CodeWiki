"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { CloudPublicConfig, HostedWikiData, PageReviewState } from "@/lib/cloud/contracts";
import { reviewAnchors } from "@/lib/cloud/review-anchors";
import {
  createReviewThread,
  getPageReviewState,
  markPageRevisionReviewed,
  replyReviewThread,
  setReviewThreadResolved,
} from "@/lib/cloud/rpc";

export function HostedReviewPanel({
  config,
  accessToken,
  cloudProjectId,
  wiki,
}: {
  config: CloudPublicConfig;
  accessToken: string;
  cloudProjectId: string;
  wiki: HostedWikiData;
}) {
  const anchors = useMemo(
    () => reviewAnchors(wiki.page.mdx, wiki.page.title),
    [wiki.page.mdx, wiki.page.title],
  );
  const [state, setState] = useState<PageReviewState | null>(null);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [body, setBody] = useState("");
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setState(await getPageReviewState(
      config,
      accessToken,
      cloudProjectId,
      wiki.snapshotId,
      wiki.page.id,
    ));
  }, [accessToken, cloudProjectId, config, wiki.page.id, wiki.snapshotId]);

  useEffect(() => {
    let cancelled = false;
    void getPageReviewState(
      config,
      accessToken,
      cloudProjectId,
      wiki.snapshotId,
      wiki.page.id,
    ).then((next) => {
      if (!cancelled) setState(next);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [accessToken, cloudProjectId, config, wiki.page.id, wiki.snapshotId]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const anchor = anchors[anchorIndex];
    if (!anchor || !body.trim()) return;
    await run(async () => {
      await createReviewThread(config, accessToken, {
        cloudProjectId,
        snapshotId: wiki.snapshotId,
        pageId: wiki.page.id,
        anchorType: anchor.type,
        anchorKey: anchor.key,
        anchorLabel: anchor.label,
        body,
      });
      setBody("");
    });
  };

  return (
    <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Review this revision</h2>
        <button
          className="rounded-md border px-2 py-1 text-xs"
          disabled={busy || state?.reviewedByMe}
          onClick={() => run(() => markPageRevisionReviewed(config, accessToken, cloudProjectId, wiki.snapshotId, wiki.page.id))}
        >
          {state?.reviewedByMe ? "Reviewed" : "Mark reviewed"}
        </button>
      </div>

      {state && state.notifications.length > 0 ? (
        <div className="rounded-md border border-primary/30 bg-primary/5 p-2 text-xs">
          <strong>{state.notifications.length} notification{state.notifications.length === 1 ? "" : "s"}</strong>
          {state.notifications.slice(0, 3).map((notification) => (
            <p key={notification.id} className="mt-1 break-words text-muted-foreground">{notification.message}</p>
          ))}
        </div>
      ) : null}

      <select className="w-full rounded-md border bg-background px-2 py-1.5 text-xs" value={anchorIndex} onChange={(event) => setAnchorIndex(Number(event.target.value))}>
        {anchors.map((anchor, index) => (
          <option key={`${anchor.type}-${anchor.key}`} value={index}>{anchor.type}: {anchor.label}</option>
        ))}
      </select>
      <textarea className="min-h-20 w-full rounded-md border bg-background p-2 text-xs" placeholder="Start an anchored discussion…" value={body} onChange={(event) => setBody(event.target.value)} />
      <button className="w-full rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground" disabled={busy || !body.trim()} onClick={create}>Start thread</button>

      <div className="space-y-3">
        {state?.threads.map((thread) => (
          <article key={thread.id} className="min-w-0 overflow-hidden rounded-md border p-2 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <strong className="break-words">{thread.anchorType}: {thread.anchorLabel}</strong>
                <p className="break-all text-muted-foreground">{thread.createdBy} · {thread.resolved ? "resolved" : "open"}</p>
              </div>
              <button className="rounded border px-1.5 py-0.5" disabled={busy} onClick={() => run(() => setReviewThreadResolved(config, accessToken, thread.id, !thread.resolved))}>
                {thread.resolved ? "Reopen" : "Resolve"}
              </button>
            </div>
            {!thread.isCurrentRevision ? (
              <p className={`mt-2 rounded p-1.5 ${thread.anchorMatches ? "bg-muted" : "bg-destructive/10 text-destructive"}`}>
                {thread.anchorMatches ? "From an earlier Page revision; anchor still matches." : "Anchor no longer matches this Page revision. Original context is preserved."}
              </p>
            ) : null}
            <div className="mt-2 space-y-2">
              {thread.comments.map((comment) => (
                <div key={comment.id} className="rounded bg-muted/50 p-2">
                  <strong className="break-all">{comment.authorEmail}</strong>
                  <p className="mt-1 whitespace-pre-wrap">{comment.body}</p>
                </div>
              ))}
            </div>
            <textarea className="mt-2 min-h-14 w-full rounded border bg-background p-1.5" placeholder="Reply, or mention @teammate@example.com" value={reply} onChange={(event) => setReply(event.target.value)} />
            <button className="mt-1 rounded border px-2 py-1" disabled={busy || !reply.trim()} onClick={() => run(async () => {
              await replyReviewThread(config, accessToken, thread.id, reply);
              setReply("");
            })}>Reply</button>
          </article>
        ))}
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
