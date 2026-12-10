"use client";

import { useEffect, useState } from "react";
import { Loader2, Radar } from "lucide-react";
import { plural } from "@/components/wiki/feature-map/plural";
import { Link } from "@/components/wiki/project-link";
import { RUN_POLL_MS } from "@/components/wiki/use-process-run";
import { isRunInFlight } from "@/lib/runs/run-model";
import { discoveryRunClient } from "@/lib/wiki/relationship-discovery/discovery-client";
// Types only: the run and its proposal are held on the server.
import type { DiscoverySnapshot } from "@/lib/wiki/relationship-discovery/run";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";

/** How often an open Overview asks again while no run is working: a run or a decision may happen in another tab. */
export const SUMMARY_REVALIDATE_MS = 5_000;

/**
 * Whether the Overview has anything to say of `run`: one of this Workspace's
 * that is working, or that finished with at least one candidate to review.
 * A finished run with no candidate has nothing to review; the map says why.
 */
function worthSaying(run: DiscoverySnapshot | null, workspaceId: string): run is DiscoverySnapshot {
  if (!run || run.workspaceId !== workspaceId) return false;
  if (isRunInFlight(run.phase)) return true;
  return run.phase === "complete" && (run.proposal?.rows.length ?? 0) > 0;
}

/**
 * The Workspace's Relationship discovery as its Overview says it (COD-303):
 * a run that is working, or a proposal that waits for a person, and nothing
 * else. A display only, apart from discovery's own run and decision hooks: it
 * reads the existing run endpoint, again on an interval, when the window
 * regains focus and when the tab is shown again, so a proposal decided or
 * discarded elsewhere leaves the Overview on the next read. It never starts,
 * approves or discards anything: the review is on the Feature map. Draws
 * nothing when there is nothing to say, and keeps no history.
 */
export function WorkspaceDiscoverySummary({ workspaceId }: { workspaceId: string }) {
  const [snapshot, setSnapshot] = useState<DiscoverySnapshot | null>(null);

  useEffect(() => {
    const client = discoveryRunClient(workspaceId);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const read = async () => {
      clearTimeout(timer);
      const result = await client.read();
      if (stopped) return;
      // A failed read says nothing new: the last answer stands until one succeeds.
      if (result.ok) {
        // A body with no run in it says there is none, as `{ run: null }` does.
        const run = result.data?.run ?? null;
        running = run !== null && isRunInFlight(run.phase);
        setSnapshot(worthSaying(run, workspaceId) ? run : null);
      }
      // A hidden tab is read again when it is shown.
      if (!document.hidden) timer = setTimeout(() => void read(), running ? RUN_POLL_MS : SUMMARY_REVALIDATE_MS);
    };
    const again = () => {
      if (!document.hidden) void read();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [workspaceId]);

  if (!snapshot) return null;
  const running = isRunInFlight(snapshot.phase);
  const rows = snapshot.proposal?.rows ?? [];
  const approvable = rows.filter((row) => row.committable).length;
  return (
    <section aria-label="Relationship discovery" data-discovery-summary className="mt-4 rounded-lg border border-border p-4">
      <p role="status" className="flex items-center gap-1.5 text-sm font-medium">
        {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Radar className="size-3.5" aria-hidden="true" />}
        {running
          ? "Relationship discovery is running."
          : `${plural(rows.length, "discovered candidate")} ${rows.length === 1 ? "waits" : "wait"} for your review${
              approvable > 0 ? `, ${approvable} ready to approve` : ""
            }.`}
      </p>
      {!running && (
        <p className="mt-1 text-xs text-muted-foreground">Nothing is written to the Workspace until you approve candidates.</p>
      )}
      <p className="mt-2 text-sm">
        <Link
          href={`${workspaceMapUrl(workspaceId)}#relationship-discovery`}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          {running ? "Follow it on the Feature map" : "Review it on the Feature map"}
        </Link>
      </p>
    </section>
  );
}
