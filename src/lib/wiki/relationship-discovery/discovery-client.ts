/**
 * Browser transport for a **Workspace**'s Relationship Discovery Run
 * (`/api/workspaces/relationship-discovery`) and its decision. The run speaks
 * the three run verbs, except that a cancel names the run it stops, so this
 * client remembers the last run it was answered with.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { deleteJson, postJson, type ActionResult } from "@/lib/http/action-result";
import { createRunClient, type RunClient } from "@/lib/runs/run-client";
import type { RunRead } from "@/lib/runs/run-model";
import type { ConnectionId, WorkspaceMapRevision } from "@/lib/wiki/workspace/workspace-map-file";
// Types only: the run and its proposal are held on the server.
import type { DiscoverySnapshot } from "./run";

const endpoint = (workspaceId: string) => `/api/workspaces/relationship-discovery?id=${encodeURIComponent(workspaceId)}`;

export function discoveryRunClient(workspaceId: string): RunClient<DiscoverySnapshot, AgentSelection> {
  const base = createRunClient<DiscoverySnapshot, AgentSelection>(endpoint(workspaceId), agentSelectionBody);
  let runId: string | null = null;
  const seen = (run: DiscoverySnapshot | null) => {
    if (run) runId = run.id;
  };
  return {
    start: async (selection) => {
      const started = await base.start(selection);
      if (started.ok) seen(started.data);
      return started;
    },
    read: async () => {
      const read = await base.read();
      if (read.ok) seen(read.data.run);
      return read;
    },
    cancel: async () =>
      runId === null
        ? { ok: false, error: "There is no Relationship Discovery Run to cancel." }
        : deleteJson<RunRead<DiscoverySnapshot>>(`${endpoint(workspaceId)}&runId=${encodeURIComponent(runId)}`),
  };
}

/** What a successful approval leaves: the Workspace map's new revision and the Connections it added. */
export type DiscoveryApproved = { approved: true; revision: WorkspaceMapRevision; connectionIds: ConnectionId[] };

/** Approve the selected candidates, against the Workspace map revision the review was shown at. */
export function approveDiscovery(
  workspaceId: string,
  input: { runId: string; seenWorkspaceRevision: WorkspaceMapRevision; candidateIds: string[] },
): Promise<ActionResult<DiscoveryApproved>> {
  return postJson<DiscoveryApproved>(`/api/workspaces/relationship-discovery/decision?id=${encodeURIComponent(workspaceId)}`, {
    action: "approve",
    ...input,
  });
}

/** Release the proposal. Nothing is written. */
export function discardDiscovery(workspaceId: string, runId: string): Promise<ActionResult<{ discarded: true }>> {
  return postJson<{ discarded: true }>(`/api/workspaces/relationship-discovery/decision?id=${encodeURIComponent(workspaceId)}`, {
    action: "discard",
    runId,
  });
}
