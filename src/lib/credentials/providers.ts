/**
 * The providers CodeWiki holds an API key for, keyed by the id the secret
 * store files them under. Not a list of its own: each provider is declared
 * once, where its consumer is (the API Agents in `agents/catalog.ts`, the
 * decision providers in `decisions/catalog.ts`, ADR-0054), and this registry
 * only reads those declarations. A provider added there is stored, read from
 * its environment variable and redacted from transcripts without an edit here.
 */

import { AGENTS } from "@/lib/agents/catalog";
import { DECISION_PROVIDERS } from "@/lib/decisions/catalog";

export type CredentialProvider =
  | NonNullable<(typeof AGENTS)[number]["api"]>["provider"]
  | (typeof DECISION_PROVIDERS)[number]["id"];

export type CredentialProviderInfo = {
  id: CredentialProvider;
  /** How messages name the provider: "DeepSeek API key is required". */
  name: string;
  /** The environment variable that, when set, overrides the stored key. */
  credentialEnv: string;
};

export const CREDENTIAL_PROVIDERS: readonly CredentialProviderInfo[] = [
  ...AGENTS.flatMap((entry) =>
    entry.api
      ? [{ id: entry.api.provider, name: entry.api.providerName, credentialEnv: entry.api.credentialEnv }]
      : [],
  ),
  ...DECISION_PROVIDERS.map((provider) => ({
    id: provider.id,
    name: provider.name,
    credentialEnv: provider.credentialEnv,
  })),
];

export function credentialProvider(id: CredentialProvider): CredentialProviderInfo {
  const provider = CREDENTIAL_PROVIDERS.find((candidate) => candidate.id === id);
  if (!provider) throw new Error(`Unknown credential provider "${id}"`);
  return provider;
}

export function isCredentialProvider(id: string): id is CredentialProvider {
  return CREDENTIAL_PROVIDERS.some((provider) => provider.id === id);
}
