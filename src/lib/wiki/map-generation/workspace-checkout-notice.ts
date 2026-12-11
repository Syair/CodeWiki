import { AGENTS } from "@/lib/agents/catalog";

/** A CLI's working directory sets its starting point, not a limit on its tools. */
export function workspaceCheckoutNotice(agentId: string): string | undefined {
  const agent = AGENTS.find((entry) => entry.id === agentId);
  if (agent?.transport !== "cli") return undefined;
  return `${agent.name} starts in each selected member’s checkout. Its tools may read other checkouts and files outside that folder. CodeWiki cannot restrict those reads.`;
}
