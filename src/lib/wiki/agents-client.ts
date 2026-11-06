/**
 * Browser transport for Agent detection and selection (ADR-0042, ADR-0058):
 * `/api/agents`, the per-provider credential routes, and the one encoding of
 * an Agent selection into a request body that every Agent-backed route reads.
 */

import type { AgentEffortConfig, AgentModelConfig } from "@/lib/agents/catalog";
import type { AgentSelection } from "@/lib/agents/preferences";
import {
  deleteJson,
  fetchJson,
  getJson,
  sharedRead,
  type ActionResult,
} from "@/lib/http/action-result";

/** A detected Agent, as `/api/agents` reports it. */
export type DetectedAgent = {
  id: string;
  name: string;
  transport: "cli" | "api";
  binary: string | null;
  available: boolean;
  path?: string | null;
  version?: string | null;
  model?: AgentModelConfig;
  modelCompatibility?: {
    source: "static" | "runtime" | "cli-default";
    warning?: string;
  };
  effort?: AgentEffortConfig;
  api?: {
    provider: "deepseek";
    baseUrl: string;
    credentialEnv: string;
    defaultModel: string;
    credentialSource: "environment" | "stored" | null;
  };
};

/**
 * The Agent fields of a request body. Absent means "the Agent's own default":
 * the server resolves no browser preference, every route folds an empty value
 * into absence (`requireAgent`), and the Planning routes refuse an empty
 * string outright — so absence is the only spelling the wire has.
 */
export type AgentSelectionBody = {
  agentId?: string;
  model?: string;
  effort?: string;
};

/**
 * Encode a picker selection for the wire. In an {@link AgentSelection} `""`
 * has one meaning, everywhere: the Agent's own default — no Agent chosen, or
 * the "Provider default" model or effort (ADR-0058 stores that choice as
 * `""`). This is the one place that meaning becomes the wire's absence, so no
 * surface decides it for itself.
 */
export function agentSelectionBody(
  selection: Partial<AgentSelection>,
): AgentSelectionBody {
  return {
    ...(selection.agentId ? { agentId: selection.agentId } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
  };
}

const AGENTS = "/api/agents";

const readCachedAgents = sharedRead(() =>
  getJson<{ agents: DetectedAgent[] }>(AGENTS),
);

/**
 * The detected Agents. Concurrent readers share one request; a `rescan` asks
 * the server to re-probe (after a credential change) and is never shared.
 */
export function readAgents(
  options: { rescan?: boolean } = {},
): Promise<ActionResult<{ agents: DetectedAgent[] }>> {
  return options.rescan
    ? getJson<{ agents: DetectedAgent[] }>(`${AGENTS}?rescan=1`)
    : readCachedAgents();
}

/** Saving or removing one provider's stored API key. */
export type CredentialClient = {
  save(apiKey: string): Promise<ActionResult<unknown>>;
  remove(): Promise<ActionResult<unknown>>;
};

export function credentialClient(endpoint: string): CredentialClient {
  return {
    save: (apiKey) => fetchJson(endpoint, { method: "PUT", body: { apiKey } }),
    remove: () => deleteJson(endpoint),
  };
}

/** The stored key of an API Agent's provider (ADR-0042). */
export function agentCredentialClient(providerId: string): CredentialClient {
  return credentialClient(`${AGENTS}/${providerId}-credential`);
}
