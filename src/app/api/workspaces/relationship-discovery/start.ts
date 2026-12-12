import type { Agent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { agentResolutionOutcome, resolveAgent } from "@/lib/agents/resolve";
import { OperationError } from "@/lib/outcome";
import { publicText } from "@/lib/wiki/relationship-discovery/proposal";
import { prepareDiscoveryStart, requireDiscoverySlot, startDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";

function cliSelection({ agentId, model, effort }: { agentId: string; model?: string; effort?: string }): Agent | null {
  if (!AGENTS.some(({ id, transport }) => id === agentId && transport === "cli")) return null;
  // The CLI selection identifies a pack-only review. Even probing the
  // executable is unnecessary when this run cannot invoke it.
  return {
    id: agentId, model: model ?? null, effort: effort ?? null, version: null, toolChannel: null,
    async invoke() { throw new Error("The discovery CLI selection is pack-only."); },
  };
}

export async function startWorkspaceDiscovery(
  id: string,
  selection: { agentId: string; model?: string; effort?: string },
  signal: AbortSignal,
  scope?: string,
) {
  if (scope === undefined) requireDiscoverySlot(id);
  const input = await prepareDiscoveryStart(id, signal, scope);
  let agent = cliSelection(selection);
  if (!agent) {
    // Share capacity with other operations in this checkout. Discovery owns
    // its usage and does not install the project's Planning telemetry sink.
    const resolved = await resolveAgent({ ...selection, policy: { capacityKey: input.agentCwd } });
    if (!resolved.ok) throw new OperationError(agentResolutionOutcome(resolved.reason), publicText(resolved.message, 360));
    agent = resolved.agent;
  }
  signal.throwIfAborted();
  return startDiscoveryRun({ ...input, agent });
}
