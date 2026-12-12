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
import { useWorkspacePlace } from "./workspace-place";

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
  return (run.proposal?.rows.length ?? 0) > 0;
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
  const place = useWorkspacePlace();
  const [snapshot, setSnapshot] = useState<DiscoverySnapshot | null>(null);

  useEffect(() => {
    const client = discoveryRunClient(workspaceId);
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Each read takes the next number; only the newest may answer. A read
    // overtaken by another, or outlived by the tab being hidden or the
    // Overview leaving, neither updates the card nor schedules the next one,
    // so one read and one timer are ever live.
    let latest = 0;
    const stopTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const read = async () => {
      stopTimer();
      if (!mounted || document.hidden) return;
      const mine = ++latest;
      const result = await client.read();
      if (!mounted || mine !== latest || document.hidden) return;
      let running = false;
      // A failed read says nothing new: the last answer stands until one succeeds.
      if (result.ok) {
        // A body with no run in it says there is none, as `{ run: null }` does.
        const run = result.data?.run ?? null;
        running = run !== null && isRunInFlight(run.phase);
        setSnapshot(worthSaying(run, workspaceId) ? run : null);
      }
      timer = setTimeout(() => void read(), running ? RUN_POLL_MS : SUMMARY_REVALIDATE_MS);
    };
    const onFocus = () => void read();
    const onVisibility = () => {
      if (!document.hidden) {
        void read();
        return;
      }
      // Hidden: nothing is asked until the tab is shown again, and a read in flight is let go.
      stopTimer();
      latest++;
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    void read();
    return () => {
      mounted = false;
      latest++;
      stopTimer();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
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
          href={`${workspaceMapUrl(workspaceId, place)}#relationship-discovery`}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          {running ? "Follow it on the Feature map" : "Review it on the Feature map"}
        </Link>
      </p>
    </section>
  );
}
