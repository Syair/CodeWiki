"use client";

import { useEffect, useState } from "react";
import type { CloudProjectRef, CloudPublicConfig, CloudSnapshotSummary } from "@/lib/cloud/contracts";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { listProjectRefs, listProjectSnapshots } from "@/lib/cloud/rpc";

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
  const [refs, setRefs] = useState<CloudProjectRef[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      listProjectSnapshots(config, accessToken, cloudProjectId),
      listProjectRefs(config, accessToken, cloudProjectId),
    ])
      .then(([nextSnapshots, nextRefs]) => {
        if (!cancelled) {
          setSnapshots(nextSnapshots);
          setRefs(nextRefs);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => { cancelled = true; };
  }, [accessToken, cloudProjectId, config]);

  return (
    <section className="space-y-2 rounded-xl border bg-card p-4 shadow-sm">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Snapshot history</h2>
      <div className="flex flex-wrap gap-1">
        {refs.map((ref) => ref.currentSnapshotId && ref.firstPageId && ref.firstPageSlug ? (
          <a key={ref.sourceRef} href={hostedPageUrl(cloudProjectId, { id: ref.firstPageId, slug: ref.firstPageSlug }, ref.isDefault ? undefined : ref.currentSnapshotId)} className="rounded border px-2 py-1 text-xs hover:border-primary/40">
            {ref.isDefault ? "default" : "ref"}: {ref.sourceRef}
          </a>
        ) : (
          <span key={ref.sourceRef} className="rounded border border-dashed px-2 py-1 text-xs text-muted-foreground">{ref.sourceRef}: no current snapshot</span>
        ))}
      </div>
      {snapshots.map((snapshot) => (
        <a
          key={snapshot.id}
          href={hostedPageUrl(
            cloudProjectId,
            { id: snapshot.firstPageId, slug: snapshot.firstPageSlug },
            snapshot.isCurrent && snapshot.isDefaultRef ? undefined : snapshot.id,
          )}
          className={`block rounded-md border p-2 text-xs hover:border-primary/40 ${snapshot.id === selectedSnapshotId ? "border-primary bg-primary/5" : ""}`}
        >
          <span className="font-semibold">{snapshot.isCurrent ? "Current" : "Historical"} · {snapshot.isDefaultRef ? "default" : "ref"}: {snapshot.sourceRef}</span>
          <span className="mt-1 block break-all font-mono text-muted-foreground">{snapshot.sourceCommitSha}</span>
          <span className="mt-1 block text-muted-foreground">{snapshot.pageCount} Pages · {snapshot.assetCount} assets · {new Date(snapshot.publishedAt).toLocaleString()}</span>
          <span className="mt-1 block break-all font-mono text-muted-foreground">wiki {snapshot.wikiRevision}</span>
        </a>
      ))}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
