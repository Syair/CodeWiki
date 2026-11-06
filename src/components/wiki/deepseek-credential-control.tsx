"use client";
import { agentCredentialClient } from "@/lib/agents/agents-client";
import { AGENTS } from "@/lib/agents/catalog";
import type { Agent } from "./use-agents";
import { ProviderCredentialControl } from "./provider-credential-control";

/** The DeepSeek API Agent's catalog entry, which names its key and its provider. */
export const DEEPSEEK_AGENT = AGENTS.find((entry) => entry.api?.provider === "deepseek");

export function DeepSeekCredentialControl({ agent, onRefresh, loading = false }: {
  agent: Agent | null;
  onRefresh: () => Promise<string | null>;
  loading?: boolean;
}) {
  if (!DEEPSEEK_AGENT?.api) return null;
  const { api } = DEEPSEEK_AGENT;
  return <ProviderCredentialControl
    providerId={api.provider} name={api.providerName} credential={agentCredentialClient(api.provider)}
    environmentVariable={api.credentialEnv} source={agent?.api?.credentialSource ?? null}
    description={`Used by every feature profile that selects the ${DEEPSEEK_AGENT.name} Agent.`}
    onRefresh={onRefresh} loading={loading}
  />;
}
