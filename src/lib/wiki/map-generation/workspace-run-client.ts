/**
 * Browser transport for Feature map generation over a **Workspace**'s
 * members (`/api/workspaces/feature-map`). Each member's proposal is reviewed
 * through that member's own run client, on its own Feature map.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { createRunClient, type RunClient } from "@/lib/runs/run-client";
import type { WorkspaceMapRunSnapshot } from "./workspace-run";

/** `members` are member identities, as the workspace stores them. */
export type WorkspaceMapRunStart = { selection: AgentSelection; members: string[] };

export function workspaceMapRunClient(
  workspaceId: string,
): RunClient<WorkspaceMapRunSnapshot, WorkspaceMapRunStart> {
  return createRunClient<WorkspaceMapRunSnapshot, WorkspaceMapRunStart>(
    `/api/workspaces/feature-map?id=${encodeURIComponent(workspaceId)}`,
    ({ selection, members }) => ({ ...agentSelectionBody(selection), members }),
  );
}
