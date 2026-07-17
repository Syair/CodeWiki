import type { AgentCatalogEntry } from "./catalog";

export type AgentSelectionDisplay = {
  agentName: string;
  modelLabel: string;
  summary: string;
  pinned: boolean;
  title: string;
};

/** User-facing description of the selector CodeWiki will pass to a CLI. The
 * empty model is deliberately explicit: it means the concrete model is not
 * known or pinned by CodeWiki, not that a model choice does not exist. */
export function describeAgentSelection(
  agents: readonly Pick<AgentCatalogEntry, "id" | "name" | "model">[],
  agentId: string,
  model: string | null | undefined,
): AgentSelectionDisplay {
  const agent = agents.find((candidate) => candidate.id === agentId);
  const agentName = agent?.name ?? agentId;
  if (!model) {
    const modelLabel = "CLI default · not pinned";
    return {
      agentName,
      modelLabel,
      summary: `${agentName} · ${modelLabel}`,
      pinned: false,
      title: `CodeWiki will not pass --model; ${agentName} will use its own configured default.`,
    };
  }

  const modelLabel =
    agent?.model?.options.find((option) => option.id === model)?.label ?? model;
  return {
    agentName,
    modelLabel,
    summary: `${agentName} · ${modelLabel}`,
    pinned: true,
    title: `CodeWiki will pass --model ${model} to ${agentName}.`,
  };
}
