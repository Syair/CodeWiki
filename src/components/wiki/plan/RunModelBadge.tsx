"use client";

import { AgentModelBadge } from "../agent-model-control";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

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
  return <AgentModelBadge selection={runAgent} prefix="Run" />;
}
