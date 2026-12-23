/**
 * Browser transport for a **Workspace**'s linking run (`/api/workspaces/linking`),
 * which speaks the three shared run verbs.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { createRunClient, type RunClient } from "@/lib/runs/run-client";
// Types only: the run is held on the server.
import type { LinkingSnapshot } from "./linking-run";

export function linkingRunClient(workspaceId: string): RunClient<LinkingSnapshot, AgentSelection> {
  return createRunClient<LinkingSnapshot, AgentSelection>(
    `/api/workspaces/linking?id=${encodeURIComponent(workspaceId)}`,
    (selection) => agentSelectionBody(selection),
  );
}
