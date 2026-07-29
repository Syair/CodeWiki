"use client";

import type { OutlineStateSnapshot } from "./types";
import { AgentModelBadge } from "../agent-model-control";

/**
 * Names the coding Agent + model driving the current planning/generation run.
 * Reads server-recorded identity rather than the editable header preference,
 * so it stays correct after a reload or a global selection change.
 */
export function RunModelBadge({
  runAgent,
}: {
  runAgent: OutlineStateSnapshot["runAgent"];
}) {
  if (!runAgent) return null;
  return (
    <AgentModelBadge
      agentId={runAgent.id}
      model={runAgent.model}
      effort={runAgent.effort}
      prefix="Run"
    />
  );
}
