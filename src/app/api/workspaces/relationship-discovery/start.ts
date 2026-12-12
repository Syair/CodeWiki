import type { Agent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { agentResolutionOutcome, resolveAgent } from "@/lib/agents/resolve";
import { OperationError } from "@/lib/outcome";
import { publicText } from "@/lib/wiki/relationship-discovery/proposal";
import { evaluateDiscoveryRun, prepareDiscoveryStart, requireDiscoverySlot, startDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";

function cliSelection({ agentId, model, effort }: { agentId: string; model?: string; effort?: string }): Agent | null {
  if (!AGENTS.some(({ id, transport }) => id === agentId && transport === "cli")) return null;
  // The CLI selection identifies a pack-only review. Even probing the
  // executable is unnecessary when this run cannot invoke it.
  return {
    id: agentId, model: model ?? null, effort: effort ?? null, version: null, toolChannel: null,
    async invoke() { throw new Error("The discovery CLI selection is pack-only."); },
  };
}

type Settings = { agentId: string; model?: string; effort?: string };
type DiscoveryRequest =
  | { mode: "local" }
  | (Settings & { mode: "evaluate"; runId: string })
  | (Settings & { mode?: undefined });

export async function startWorkspaceDiscovery(
  id: string,
  selection: DiscoveryRequest,
  signal: AbortSignal,
  scope?: string,
) {
  if (scope === undefined && selection.mode !== "evaluate") requireDiscoverySlot(id);
  if (selection.mode === "local") {
    const input = await prepareDiscoveryStart(id, signal);
    signal.throwIfAborted();
    return startDiscoveryRun({ ...input, agent: null });
  }
  if (selection.mode === "evaluate" && !AGENTS.some(entry => entry.id === selection.agentId && entry.transport === "api")) {
    throw new OperationError("bad-request", "Choose an API Agent to evaluate the proposal.");
  }
  const input = await prepareDiscoveryStart(id, signal, scope);
  let agent = cliSelection(selection);
  if (!agent) {
    // Share capacity with other operations in this checkout. Discovery owns
    // its usage and does not install the project's Planning telemetry sink.
    const { agentId, model, effort } = selection;
    const resolved = await resolveAgent({ agentId, model, effort, policy: { capacityKey: input.agentCwd } });
    if (!resolved.ok) throw new OperationError(agentResolutionOutcome(resolved.reason), publicText(resolved.message, 360));
    agent = resolved.agent;
  }
  signal.throwIfAborted();
  if (selection.mode === "evaluate") {
    // Resolution may have waited for credentials. Check the live roster
    // and map revisions again before handing any evidence to a provider.
    const current = await prepareDiscoveryStart(id, signal);
    signal.throwIfAborted();
    return evaluateDiscoveryRun(current, selection.runId, agent);
  }
  return startDiscoveryRun({ ...input, agent });
}
