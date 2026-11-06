/**
 * The Agent a one-shot operation runs on a project: resolved from the
 * WikiTarget the operation already acts on, so the two cannot name different
 * projects (COD-172). Its capacity pool is that project's (`AgentPolicy`'s
 * key is "the project cwd"), and its invocations report into that project's
 * telemetry sink, whichever surface asked: an app route, the CLI's sweep.
 *
 * Planning runs build their own policy, since a run's telemetry is owned by
 * the run (`ProjectAgentTelemetry.ownedBy`); a one-shot has no run to be
 * superseded, so it bills always.
 */

import {
  agentResolutionOutcome,
  resolveAgent,
  type ResolveAgentInput,
  type ResolveAgentResult,
} from "@/lib/agents/resolve";
import type { Agent } from "@/lib/agents/agent";
import { OperationError } from "@/lib/outcome";
import { createProjectAgentTelemetry } from "@/lib/wiki/planning/agent-telemetry";
import type { WikiTarget } from "@/lib/wiki/store/target";

/** Which Agent to run, as a caller names it; omitted, the first available. */
type AgentSelection = Pick<ResolveAgentInput, "agentId" | "model" | "effort">;

export function resolveProjectAgent(
  target: Pick<WikiTarget, "cwd">,
  selection: AgentSelection,
  opts: Pick<ResolveAgentInput, "runtimePolicy"> & {
    /** The resolver; injectable for a test that runs without detection. */
    resolve?: typeof resolveAgent;
  } = {},
): Promise<ResolveAgentResult> {
  return (opts.resolve ?? resolveAgent)({
    ...selection,
    policy: {
      capacityKey: target.cwd,
      onCall: createProjectAgentTelemetry({ projectPath: target.cwd }).onCall,
    },
    ...(opts.runtimePolicy ? { runtimePolicy: opts.runtimePolicy } : {}),
  });
}

/**
 * {@link resolveProjectAgent}, or the refusal thrown as an
 * {@link OperationError} of its class, for a surface that reports refusals
 * by throwing them.
 */
export async function requireProjectAgent(
  ...args: Parameters<typeof resolveProjectAgent>
): Promise<Agent> {
  const resolved = await resolveProjectAgent(...args);
  if (!resolved.ok) {
    throw new OperationError(agentResolutionOutcome(resolved.reason), resolved.message);
  }
  return resolved.agent;
}
