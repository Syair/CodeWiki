/**
 * A typed stand-in for `useAgents`' answer, so a component test that mocks the
 * hook states only what its case is about and still fails to compile when the
 * {@link AgentChoice} shape changes.
 */

// Types only: the tests that use this stub mock `use-agents` itself, and a
// value import from it inside that mock's factory would wait on the factory.
import type { Agent, AgentChoice } from "@/components/wiki/use-agents";
import type { AgentSelection } from "@/lib/agents/preferences";

/** A detected, available CLI Agent. */
export function detectedAgent(over: Partial<Agent> = {}): Agent {
  return {
    id: "codex",
    name: "Codex",
    transport: "cli",
    binary: "codex",
    available: true,
    path: "/usr/bin/codex",
    version: null,
    ...over,
  };
}

/**
 * `selection` defaults to Codex at its own default model and effort; an empty
 * `agentId` stands for "nothing can run".
 */
export function stubAgentChoice(
  over: { agents?: Agent[] | null; selection?: Partial<AgentSelection> } = {},
): AgentChoice {
  const agents = over.agents === undefined ? [detectedAgent()] : over.agents;
  const selection: AgentSelection = {
    agentId: "codex",
    model: "",
    effort: "",
    ...over.selection,
  };
  const canRun = selection.agentId !== "";
  return {
    agents,
    selection,
    set: { agent: () => {}, model: () => {}, effort: () => {} },
    canRun,
    unavailableReason: agents === null || canRun ? null : "No Agent available.",
  };
}
