"use client";

import { createClient, type Session } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CloudPublicConfig, CurrentCloudPage } from "@/lib/cloud/contracts";
import { getCurrentCloudPage } from "@/lib/cloud/rpc";

export function HostedPrivatePage({
  config,
  cloudProjectId,
  slug,
}: {
  config: CloudPublicConfig | null;
  cloudProjectId: string;
  slug: string;
}) {
  const client = useMemo(
    () => config ? createClient(config.url, config.publishableKey, { auth: { flowType: "pkce", persistSession: true } }) : null,
    [config],
  );
  const [session, setSession] = useState<Session | null>(null);
  const [page, setPage] = useState<CurrentCloudPage | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (token: string) => {
    if (!config) return;
    setLoading(true);
    setError(null);
    try {
      setPage(await getCurrentCloudPage(config, token, cloudProjectId, slug));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setPage(null);
    } finally {
      setLoading(false);
    }
  }, [cloudProjectId, config, slug]);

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

  if (!config) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">CodeWiki Cloud is not configured.</div>;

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
        <p className="mt-1 text-sm text-muted-foreground">Sign in as the project owner to read this snapshot.</p>
        <div className="mt-4 space-y-3">
          <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" type="email" value={email} placeholder="you@example.com" onChange={(event) => setEmail(event.target.value)} />
          <input className="w-full rounded-md border bg-background px-3 py-2 text-sm" type="password" value={password} placeholder="Password" onChange={(event) => setPassword(event.target.value)} />
          <button className="w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground" onClick={signIn}>Sign in</button>
        </div>
        {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
      </div>
    );
  }

  if (loading) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">Loading private Page…</div>;
  if (error) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6 text-destructive">{error}</div>;
  if (!page) return <div className="mx-auto max-w-3xl rounded-xl border bg-card p-6">Published Page not found.</div>;

  return (
    <article className="mx-auto max-w-4xl rounded-xl border bg-card shadow-sm">
      <header className="border-b px-6 py-5">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Private immutable snapshot</p>
        <h1 className="mt-1 text-2xl font-semibold">{page.title}</h1>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
          <span>source {page.source_ref}@{page.source_commit_sha}</span>
          <span>wiki {page.wiki_revision}</span>
        </div>
      </header>
      <pre className="overflow-x-auto whitespace-pre-wrap p-6 font-mono text-sm leading-6">{page.mdx}</pre>
    </article>
  );
}
