/**
 * Agent resolution: the seam every caller goes through to turn a catalog id
 * into an invokable {@link Agent}.
 */

import { createCliAgent, type Agent } from "./agent";
import { effortArgsFor, modelArgsFor } from "./catalog";
import { getDeepSeekCredential } from "./credentials";
import { createDeepSeekAgent } from "./deepseek";
import { detectAgents } from "./detect-cache";
import type { AgentStatus } from "./detect";

/**
 * Resolve a catalog id — or, with no id, the first available agent — to an
 * invokable {@link Agent}, or the reason it can't be: `unknown` (no such id),
 * `unavailable` (found but not configured), or `none-available` (no id given
 * and no configured Agent). This centralizes transport-specific construction,
 * including the "requested Agent, else first available" default used by routes.
 * Callers map the neutral `reason` to their own error surface (unknown →
 * not-found, the rest → conflict, per `outline-ops`), so this stays decoupled
 * from any one transport's status codes. `agents` is injectable for tests.
 *
 * Optional model and effort selections are validated against the catalog here,
 * so invalid caller input never reaches spawn.
 */
export type ResolveAgentResult =
  | { ok: true; agent: Agent }
  | {
      ok: false;
      reason:
        | "unknown"
        | "unavailable"
        | "none-available"
        | "unknown-model"
        | "unknown-effort";
      message: string;
    };

export async function resolveAgent(
  agentId?: string,
  model?: string,
  effort?: string,
  /** Injectable for tests; omitted, detection runs (and is memoized). */
  detected?: AgentStatus[],
): Promise<ResolveAgentResult> {
  const agents = detected ?? (await detectAgents());
  if (agentId === undefined) {
    const first = agents.find((a) => a.available);
    if (!first) {
      return {
        ok: false,
        reason: "none-available",
        message: "No configured Agent is available",
      };
    }
    return bind(first, model, effort);
  }
  const status = agents.find((a) => a.id === agentId);
  if (!status) {
    return { ok: false, reason: "unknown", message: `Unknown agentId "${agentId}"` };
  }
  if (!status.available) {
    return {
      ok: false,
      reason: "unavailable",
      message:
        status.transport === "api" && status.api
          ? `Configure ${status.name} in Model Setup or set ${status.api.credentialEnv}`
          : `Agent "${status.id}" not on PATH`,
    };
  }
  return bind(status, model, effort);
}

/** Validate the requested model and effort against the allowlist, then wrap it. */
async function bind(
  status: AgentStatus,
  model?: string,
  effort?: string,
): Promise<ResolveAgentResult> {
  if (status.transport === "api") {
    const selectedModel = model || status.api?.defaultModel;
    const choice = status.model?.options.find((option) => option.id === selectedModel);
    if (!selectedModel || !choice) {
      return {
        ok: false,
        reason: "unknown-model",
        message: `Unknown model "${selectedModel ?? ""}" for agent "${status.id}"`,
      };
    }
    if (
      effort &&
      !choice.efforts?.includes(effort as NonNullable<typeof choice.efforts>[number])
    ) {
      return {
        ok: false,
        reason: "unknown-effort",
        message: `Effort "${effort}" is not supported by model "${selectedModel}"`,
      };
    }
    if (!status.api || status.api.provider !== "deepseek") {
      return { ok: false, reason: "unavailable", message: "API agent is not configured" };
    }
    const credential = await getDeepSeekCredential();
    if (!credential) {
      return {
        ok: false,
        reason: "unavailable",
        message: `Configure ${status.name} in Model Setup or set ${status.api.credentialEnv}`,
      };
    }
    return {
      ok: true,
      agent: createDeepSeekAgent({
        apiKey: credential.apiKey,
        baseUrl: status.api.baseUrl,
        model: selectedModel,
        effort,
      }),
    };
  }

  const check = modelArgsFor(status, model);
  if (!check.ok) return { ok: false, reason: "unknown-model", message: check.message };
  const effortCheck = effortArgsFor(status, model, effort);
  if (!effortCheck.ok) {
    return { ok: false, reason: "unknown-effort", message: effortCheck.message };
  }
  return { ok: true, agent: createCliAgent(status, model, effort) };
}
