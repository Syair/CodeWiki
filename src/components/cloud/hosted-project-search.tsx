"use client";

import { useState } from "react";
import type { CloudPublicConfig, HostedWikiData, ProjectSnapshotSearchResult } from "@/lib/cloud/contracts";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { searchProjectSnapshot } from "@/lib/cloud/rpc";

export function HostedProjectSearch({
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
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<ProjectSnapshotSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const search = async () => {
    if (query.trim().length < 2) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await searchProjectSnapshot(
        config, accessToken, cloudProjectId, wiki.snapshotId, query,
      ));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-2 rounded-xl border bg-card p-4 shadow-sm">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Search this snapshot</h2>
      <div className="flex gap-1">
        <input
          className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-xs"
          placeholder="Title, text, intent, symbol…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void search(); }}
        />
        <button className="rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground" disabled={busy || query.trim().length < 2} onClick={search}>Search</button>
      </div>
      {result ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{result.pageResults.length} Pages · {result.capabilityResults.length} Capabilities</p>
          {result.pageResults.map((page) => (
            <a key={page.pageId} href={hostedPageUrl(cloudProjectId, { id: page.pageId, slug: page.slug }, result.snapshotId)} className="block rounded-md border p-2 text-xs hover:border-primary/40">
              <strong>{page.title}</strong>
              <span className="ml-1 text-muted-foreground">{page.pageType}</span>
              <span className="mt-1 block line-clamp-2 text-muted-foreground">{page.snippet}</span>
            </a>
          ))}
          {result.capabilityResults.map((capability) => (
            <a key={`${capability.pageId}-${capability.path}-${capability.symbol}`} href={hostedPageUrl(cloudProjectId, { id: capability.pageId, slug: capability.slug }, result.snapshotId)} className="block rounded-md border border-dashed p-2 text-xs hover:border-primary/40">
              <strong>{capability.symbol}</strong>
              <span className="ml-1 text-muted-foreground">{capability.reuseStatus}</span>
              <span className="mt-1 block break-all font-mono text-muted-foreground">{capability.path}</span>
              <span className="mt-1 block">{capability.purpose}</span>
              <span className="mt-1 block text-muted-foreground">Page: {capability.pageTitle}</span>
            </a>
          ))}
        </div>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
