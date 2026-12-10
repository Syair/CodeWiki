"use client";

import { useMemo } from "react";
import { Loader2, Radar } from "lucide-react";
import { plural } from "@/components/wiki/feature-map/plural";
import { Link } from "@/components/wiki/project-link";
import { useProcessRun } from "@/components/wiki/use-process-run";
import type { AgentSelection } from "@/lib/agents/preferences";
import { isRunInFlight } from "@/lib/runs/run-model";
import { discoveryRunClient } from "@/lib/wiki/relationship-discovery/discovery-client";
// Types only: the run and its proposal are held on the server.
import type { DiscoverySnapshot } from "@/lib/wiki/relationship-discovery/run";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";

/**
 * The Workspace's Relationship discovery as its Overview says it (COD-303):
 * a run that is working, or a proposal that waits for a person, and nothing
 * else. Read from the run itself, with the same rule the discovery panel
 * adopts one by, and never started, approved or discarded from here: the
 * review is on the Feature map, where every candidate's evidence is read.
 * Draws nothing when there is no run or proposal, and keeps no history.
 */
export function WorkspaceDiscoverySummary({ workspaceId }: { workspaceId: string }) {
  const client = useMemo(() => discoveryRunClient(workspaceId), [workspaceId]);
  const { snapshot } = useProcessRun<DiscoverySnapshot, AgentSelection>({
    client,
    label: "Relationship Discovery Run",
    attach: (run) => isRunInFlight(run.phase) || run.proposal !== null,
  });
  if (!snapshot || snapshot.workspaceId !== workspaceId) return null;
  const running = isRunInFlight(snapshot.phase);
  const proposal = snapshot.phase === "complete" ? snapshot.proposal : null;
  if (!running && !proposal) return null;
  const approvable = proposal ? proposal.rows.filter((row) => row.committable).length : 0;
  return (
    <section aria-label="Relationship discovery" data-discovery-summary className="mt-4 rounded-lg border border-border p-4">
      <p role="status" className="flex items-center gap-1.5 text-sm font-medium">
        {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Radar className="size-3.5" aria-hidden="true" />}
        {running
          ? "Relationship discovery is running."
          : `${plural(proposal!.rows.length, "discovered candidate")} ${proposal!.rows.length === 1 ? "waits" : "wait"} for your review${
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
