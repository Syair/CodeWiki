import { effectiveModel, type AgentCatalogEntry } from "./catalog";

type AgentSelectionDisplay = {
  agentName: string;
  modelLabel: string;
  effortLabel: string | null;
  summary: string;
  pinned: boolean;
  title: string;
};

/**
 * User-facing description of the model and effort CodeWiki will run. It reads
 * the same "no model chosen" rule Agent resolution binds ({@link effectiveModel}),
 * so an API Agent's catalog default is named rather than shown as unpinned.
 */
export function describeAgentSelection(
  agents: readonly Pick<AgentCatalogEntry, "id" | "name" | "transport" | "api" | "model" | "effort">[],
  agentId: string,
  model: string | null | undefined,
  effort?: string | null,
): AgentSelectionDisplay {
  const agent = agents.find((candidate) => candidate.id === agentId);
  const agentName = agent?.name ?? agentId;
  const runs = agent ? effectiveModel(agent, model) : model ? { model, source: "selected" as const } : null;
  if (!runs?.model) {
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
    agent?.model?.options.find((option) => option.id === runs.model)?.label ?? runs.model;
  const effortLabel = effort
    ? agent?.effort?.options.find((option) => option.id === effort)?.label ?? effort
    : null;
  const effortSummary = effortLabel ? ` · ${effortLabel} effort` : "";
  const summary = `${agentName} · ${modelLabel}${effortSummary}`;
  if (runs.source === "catalog-default") {
    return {
      agentName,
      modelLabel,
      effortLabel,
      summary,
      pinned: true,
      title: effort
        ? `CodeWiki will run ${agentName}'s default model ${runs.model} with ${effort} effort.`
        : `CodeWiki will run ${agentName}'s default model ${runs.model}; effort remains the provider default.`,
    };
  }
  return {
    agentName,
    modelLabel,
    effortLabel,
    summary,
    pinned: true,
    title: effort
      ? `CodeWiki will pin model ${runs.model} with ${effort} effort for ${agentName}.`
      : `CodeWiki will pass --model ${runs.model} to ${agentName}; effort remains the CLI default.`,
  };
}
