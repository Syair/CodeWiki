"use client";

import { useMemo } from "react";
import { Loader2 } from "lucide-react";
import { useProcessRun } from "@/components/wiki/use-process-run";
import { Link } from "@/components/wiki/project-link";
import { workspaceGenerationStatus } from "@/lib/wiki/map-generation/workspace-run-status";
import type { WorkspaceMapRunSnapshot, WorkspaceMemberRun } from "@/lib/wiki/map-generation/workspace-run";
import {
  workspaceMapRunClient,
  type WorkspaceMapRunStart,
} from "@/lib/wiki/map-generation/workspace-run-client";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { useWorkspacePlace } from "./workspace-place";

const COUNTED: { status: WorkspaceMemberRun["status"]; one: string; many: string }[] = [
  { status: "review", one: "proposal waits for review in its project", many: "proposals wait for review in their projects" },
  { status: "running", one: "member is being generated", many: "members are being generated" },
  { status: "queued", one: "member waits its turn", many: "members wait their turn" },
  { status: "unstarted", one: "member was never started", many: "members were never started" },
  { status: "failed", one: "member failed", many: "members failed" },
  { status: "skipped", one: "member was not generated", many: "members were not generated" },
  { status: "cancelled", one: "member was cancelled", many: "members were cancelled" },
];

/**
 * Where the Workspace's last Feature map generation run stands, for its
 * Overview (COD-302): counted from that run's own snapshot and nothing else,
 * with no history kept. It starts nothing; the controls and each member's
 * review link are on the Projects screen, and every proposal is reviewed and
 * approved in its own project. Draws nothing when there is no run.
 */
export function WorkspaceGenerationSummary({ workspaceId }: { workspaceId: string }) {
  const place = useWorkspacePlace();
  const client = useMemo(() => workspaceMapRunClient(workspaceId), [workspaceId]);
  const { snapshot } = useProcessRun<WorkspaceMapRunSnapshot, WorkspaceMapRunStart>({
    client,
    label: "Workspace Feature map generation run",
    attach: () => true,
    followLatest: true,
    matches: (snapshot) => snapshot.workspaceId === workspaceId,
  });
  // A run of another Workspace is never this one's.
  if (!snapshot || snapshot.workspaceId !== workspaceId) return null;
  const { running, message, members } = workspaceGenerationStatus(snapshot);
  const counts = COUNTED.map((entry) => ({
    ...entry,
    n: members.filter((member) => member.status === entry.status).length,
  })).filter((entry) => entry.n > 0);
  return (
    <section aria-label="Feature map generation" data-generation-summary className="mt-4 rounded-lg border border-border p-4">
      <p role="status" className="flex items-center gap-1.5 text-sm font-medium">
        {running && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
        {message}
      </p>
      {snapshot.checkoutNotice && (
        <p className="mt-2 max-w-2xl text-sm text-amber-800 dark:text-amber-300">{snapshot.checkoutNotice}</p>
      )}
      {counts.length > 0 && (
        <ul className="mt-1 text-sm text-muted-foreground">
          {counts.map((entry) => (
            <li key={entry.status}>
              {entry.n} {entry.n === 1 ? entry.one : entry.many}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-sm">
        <Link
          href={workspaceUrl(workspaceId, "projects", place)}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          Follow it in Projects
        </Link>
      </p>
    </section>
  );
}
