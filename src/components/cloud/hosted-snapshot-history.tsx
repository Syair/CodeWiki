"use client";

import { useEffect, useState } from "react";
import type { CloudPublicConfig, CloudSnapshotSummary } from "@/lib/cloud/contracts";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { listProjectSnapshots } from "@/lib/cloud/rpc";

export function HostedSnapshotHistory({
  config,
  accessToken,
  cloudProjectId,
  selectedSnapshotId,
}: {
  config: CloudPublicConfig;
  accessToken: string;
  cloudProjectId: string;
  selectedSnapshotId: string;
}) {
  const [snapshots, setSnapshots] = useState<CloudSnapshotSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listProjectSnapshots(config, accessToken, cloudProjectId)
      .then((next) => { if (!cancelled) setSnapshots(next); })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => { cancelled = true; };
  }, [accessToken, cloudProjectId, config]);

  return (
    <section className="space-y-2 rounded-xl border bg-card p-4 shadow-sm">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Snapshot history</h2>
      {snapshots.map((snapshot) => (
        <a
          key={snapshot.id}
          href={hostedPageUrl(
            cloudProjectId,
            { id: snapshot.firstPageId, slug: snapshot.firstPageSlug },
            snapshot.isCurrent ? undefined : snapshot.id,
          )}
          className={`block rounded-md border p-2 text-xs hover:border-primary/40 ${snapshot.id === selectedSnapshotId ? "border-primary bg-primary/5" : ""}`}
        >
          <span className="font-semibold">{snapshot.isCurrent ? "Current" : "Historical"} · {snapshot.sourceRef}</span>
          <span className="mt-1 block break-all font-mono text-muted-foreground">{snapshot.sourceCommitSha}</span>
          <span className="mt-1 block text-muted-foreground">{snapshot.pageCount} Pages · {snapshot.assetCount} assets · {new Date(snapshot.publishedAt).toLocaleString()}</span>
          <span className="mt-1 block break-all font-mono text-muted-foreground">wiki {snapshot.wikiRevision}</span>
        </a>
      ))}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
