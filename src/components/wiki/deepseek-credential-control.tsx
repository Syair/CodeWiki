"use client";
import { agentCredentialClient } from "@/lib/agents/agents-client";
import type { Agent } from "./use-agents";
import { ProviderCredentialControl } from "./provider-credential-control";

export function DeepSeekCredentialControl({ agent, onRefresh, loading = false }: {
  agent: Agent | null;
  onRefresh: () => Promise<void>;
  loading?: boolean;
}) {
  return <ProviderCredentialControl
    providerId="deepseek" name="DeepSeek" credential={agentCredentialClient("deepseek")}
    environmentVariable="DEEPSEEK_API_KEY" source={agent?.api?.credentialSource ?? null}
    description="Used by every feature profile that selects the DeepSeek API Agent."
    onRefresh={onRefresh} loading={loading}
  />;
}
