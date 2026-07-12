"use client";

import { createClient, type Session } from "@supabase/supabase-js";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CloudPublicConfig, HostedWikiData } from "@/lib/cloud/contracts";
import { flattenHostedForest, relatedHostedPages } from "@/lib/cloud/hosted-reader-data";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { getHostedWiki } from "@/lib/cloud/rpc";
import { HostedReviewPanel } from "./hosted-review-panel";
import { HostedSnapshotHistory } from "./hosted-snapshot-history";
import { HostedProjectSearch } from "./hosted-project-search";

const SafeMdxRenderer = dynamic(
  () => import("./safe-mdx-renderer").then((module) => module.SafeMdxRenderer),
  { ssr: false, loading: () => <p className="text-sm text-muted-foreground">Preparing safe Page representation…</p> },
);

export function HostedPrivatePage({
  config,
  cloudProjectId,
  pageKey,
  snapshotId,
}: {
  config: CloudPublicConfig | null;
  cloudProjectId: string;
  pageKey: string;
  snapshotId?: string;
}) {
  const client = useMemo(
    () => config ? createClient(config.url, config.publishableKey, {
      auth: { flowType: "pkce", persistSession: true },
    }) : null,
    [config],
  );
  const [session, setSession] = useState<Session | null>(null);
  const [wiki, setWiki] = useState<HostedWikiData | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (token: string) => {
    if (!config) return;
    setLoading(true);
    setError(null);
    try {
      const next = await getHostedWiki(config, token, cloudProjectId, pageKey, snapshotId);
      setWiki(next);
      if (next) {
        window.history.replaceState(
          null,
          "",
          hostedPageUrl(cloudProjectId, next.page, next.isCurrent && next.isDefaultRef ? undefined : next.snapshotId),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setWiki(null);
    } finally {
      setLoading(false);
    }
  }, [cloudProjectId, config, pageKey, snapshotId]);

  useEffect(() => {
    if (!client) return;
    void client.auth.getSession().then(({ data }) => {
      setSession(data.session);
      if (data.session) void load(data.session.access_token);
    });
    const { data } = client.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      if (next) void load(next.access_token);
    });
    return () => data.subscription.unsubscribe();
  }, [client, load]);

  const navigation = useMemo(
    () => flattenHostedForest(wiki?.pages ?? []),
    [wiki?.pages],
  );
  const related = useMemo(
    () => wiki ? relatedHostedPages(wiki.page.id, wiki.routingMap) : [],
    [wiki],
  );

  if (!config) {
    return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">CodeWiki Cloud is not configured.</div>;
  }

  if (!session) {
    const signIn = async () => {
      if (!client) return;
      setError(null);
      const { error: authError } = await client.auth.signInWithPassword({ email, password });
      if (authError) setError(authError.message);
    };
    return (
      <div className="mx-auto max-w-md rounded-xl border bg-card p-6 shadow-sm">
        <h1 className="text-xl font-semibold">Private CodeWiki Page</h1>
        <p className="mt-1 text-sm text-muted-foreground">Sign in with a permitted project account to read this snapshot.</p>
        <div className="mt-4 space-y-3">
          <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" type="email" value={email} placeholder="you@example.com" onChange={(event) => setEmail(event.target.value)} />
          <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" type="password" value={password} placeholder="Password" onChange={(event) => setPassword(event.target.value)} />
          <button className="w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" onClick={signIn}>Sign in</button>
        </div>
        {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
      </div>
    );
  }

  if (loading) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">Loading private wiki…</div>;
  if (error) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6 text-destructive">{error}</div>;
  if (!wiki) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">Published Page not found.</div>;

  return (
    <div className="mx-auto grid max-w-[1600px] gap-5 xl:grid-cols-[260px_minmax(0,1fr)_320px]">
      <aside className="rounded-xl border bg-card p-3 shadow-sm xl:sticky xl:top-6 xl:max-h-[calc(100vh-3rem)] xl:overflow-y-auto">
        <p className="px-2 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Snapshot navigation</p>
        <nav aria-label="Published Pages">
          {navigation.map((page) => (
            <a
              key={page.id}
              href={hostedPageUrl(cloudProjectId, page, wiki.isCurrent && wiki.isDefaultRef ? undefined : wiki.snapshotId)}
              className={`block rounded-md py-1.5 pr-2 text-sm hover:bg-muted ${page.id === wiki.page.id ? "bg-primary/10 font-medium text-primary" : ""}`}
              style={{ paddingLeft: `${0.5 + Math.min(page.depth, 6) * 0.75}rem` }}
            >
              {page.title}
            </a>
          ))}
        </nav>
      </aside>

      <article className="min-w-0 rounded-xl border bg-card shadow-sm">
        <header className="border-b px-6 py-5">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {wiki.isCurrent
              ? wiki.isDefaultRef ? "Current default-ref snapshot" : "Current feature-ref snapshot"
              : "Historical immutable snapshot"}
          </p>
          <h1 className="mt-1 text-2xl font-semibold">{wiki.page.title}</h1>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
            <span>source {wiki.sourceRevision.ref}@{wiki.sourceRevision.commitSha}</span>
            <span>wiki {wiki.wikiRevision}</span>
            <span>page {wiki.page.id}</span>
          </div>
        </header>
        <div className="p-6">
          <SafeMdxRenderer
            mdx={wiki.page.mdx}
            cloudProjectId={cloudProjectId}
            routingMap={wiki.routingMap}
            snapshotId={wiki.isCurrent && wiki.isDefaultRef ? undefined : wiki.snapshotId}
          />
        </div>
      </article>

      <aside className="space-y-3 xl:sticky xl:top-6 xl:h-fit">
        <HostedProjectSearch
          config={config}
          accessToken={session.access_token}
          cloudProjectId={cloudProjectId}
          wiki={wiki}
        />
        <HostedSnapshotHistory
          config={config}
          accessToken={session.access_token}
          cloudProjectId={cloudProjectId}
          selectedSnapshotId={wiki.snapshotId}
        />
        <section className="space-y-3 rounded-xl border bg-card p-4 shadow-sm">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Related in this snapshot</h2>
          {related.length > 0 ? related.map((page) => (
            <a key={page.id} href={hostedPageUrl(cloudProjectId, page, wiki.isCurrent && wiki.isDefaultRef ? undefined : wiki.snapshotId)} className="block rounded-md border p-2 text-sm hover:border-primary/40 hover:bg-primary/5">
              <span className="font-medium">{page.title}</span>
              <span className="mt-1 block text-xs text-muted-foreground">{page.score} shared source reference{page.score === 1 ? "" : "s"}</span>
            </a>
          )) : <p className="text-sm text-muted-foreground">No related Pages in this snapshot.</p>}
        </section>
        <HostedReviewPanel
          config={config}
          accessToken={session.access_token}
          cloudProjectId={cloudProjectId}
          wiki={wiki}
        />
      </aside>
    </div>
  );
}
