import type { AgentCatalogEntry } from "./catalog";

export type AgentSelectionDisplay = {
  agentName: string;
  modelLabel: string;
  effortLabel: string | null;
  summary: string;
  pinned: boolean;
  title: string;
};

/** User-facing description of the model and effort CodeWiki will pass to a CLI. */
export function describeAgentSelection(
  agents: readonly Pick<AgentCatalogEntry, "id" | "name" | "model" | "effort">[],
  agentId: string,
  model: string | null | undefined,
  effort?: string | null,
): AgentSelectionDisplay {
  const agent = agents.find((candidate) => candidate.id === agentId);
  const agentName = agent?.name ?? agentId;
  if (!model) {
    const modelLabel = "CLI default · not pinned";
    return {
      agentName,
      modelLabel,
      effortLabel: null,
      summary: `${agentName} · ${modelLabel}`,
      pinned: false,
      title: `CodeWiki will not pin a model or effort; ${agentName} will use its own configured defaults.`,
    };
  }

  const modelLabel =
    agent?.model?.options.find((option) => option.id === model)?.label ?? model;
  const effortLabel = effort
    ? agent?.effort?.options.find((option) => option.id === effort)?.label ?? effort
    : null;
  const effortSummary = effortLabel ? ` · ${effortLabel} effort` : "";
  return {
    agentName,
    modelLabel,
    effortLabel,
    summary: `${agentName} · ${modelLabel}${effortSummary}`,
    pinned: true,
    title: effort
      ? `CodeWiki will pin model ${model} with ${effort} effort for ${agentName}.`
      : `CodeWiki will pass --model ${model} to ${agentName}; effort remains the CLI default.`,
  };
}
