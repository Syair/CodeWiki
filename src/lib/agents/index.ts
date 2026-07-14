/**
 * Public surface of the local-agent scanner. Framework-agnostic — importing
 * this module has no side effects (no scans, no spawns, no env mutation).
 *
 * Primitives:
 *   - AGENTS         the catalog (re-exported from ./catalog)
 *   - detectAgents() lazy + memoized scan of PATH; safe to call repeatedly
 *   - rescan()       invalidate the cache and re-detect (users install CLIs
 *                    after the app starts; call this from a UI "Rescan" action
 *                    or a periodic refresh)
 *   - invokeAgent()  spawn the chosen CLI and return a ChildProcess
 *   - createCliAgent / createFakeAgent  the Agent port's two adapters
 */

import { detect, type AgentStatus } from "./detect";
import { createCliAgent, type Agent } from "./agent";
import { modelArgsFor } from "./catalog";

export {
  AGENTS,
  modelArgsFor,
  type AgentCatalogEntry,
  type AgentModelConfig,
  type AgentModelOption,
} from "./catalog";
export { invokeAgent, type InvokeOptions } from "./invoke";
export {
  collectAgentOutput,
  AgentOutputLimitError,
  type CollectOptions,
  type CollectResult,
} from "./collect";
export {
  type Agent,
  type AgentInvokeOptions,
  type AgentResult,
  type FakeResponse,
  type FakeAgentSpec,
  type FakeAgent,
  type FakeAgentCall,
  createCliAgent,
  createFakeAgent,
} from "./agent";
export { type AgentStatus };
export { meteredAgent, type AgentCall } from "./metered";

let cache: AgentStatus[] | null = null;

export function detectAgents(): AgentStatus[] {
  if (cache !== null) return cache;
  cache = detect();
  return cache;
}

export function rescan(): AgentStatus[] {
  cache = detect();
  return cache;
}

/**
 * Resolve a catalog id — or, with no id, the first available agent — to an
 * invokable {@link Agent}, or the reason it can't be: `unknown` (no such id),
 * `unavailable` (found but not on PATH), `none-available` (no id given and
 * nothing on PATH). This collapses the detect → find → availability-check →
 * `createCliAgent` boilerplate that every generation route repeated, including
 * the "requested agent, else first available" default the agent-facing routes
 * use. Callers map the neutral `reason` to their own error surface (unknown →
 * not-found, the rest → conflict, per `outline-ops`), so this stays decoupled
 * from any one transport's status codes. `agents` is injectable for tests.
 *
 * An optional `model` binds a `--model` selection to the resolved agent. It is
 * validated against the agent's catalog allowlist here (reason `unknown-model`
 * — a caller error, mapped to 400) so an invalid choice never reaches spawn.
 */
export type ResolveAgentResult =
  | { ok: true; agent: Agent }
  | {
      ok: false;
      reason: "unknown" | "unavailable" | "none-available" | "unknown-model";
      message: string;
    };

export function resolveAgent(
  agentId?: string,
  model?: string,
  agents: AgentStatus[] = detectAgents(),
): ResolveAgentResult {
  if (agentId === undefined) {
    const first = agents.find((a) => a.available);
    if (!first) {
      return {
        ok: false,
        reason: "none-available",
        message: "No agent available on PATH",
      };
    }
    return bind(first, model);
  }
  const status = agents.find((a) => a.id === agentId);
  if (!status) {
    return { ok: false, reason: "unknown", message: `Unknown agentId "${agentId}"` };
  }
  if (!status.available) {
    return {
      ok: false,
      reason: "unavailable",
      message: `Agent "${status.id}" not on PATH`,
    };
  }
  return bind(status, model);
}

/** Validate the requested model against the agent's allowlist, then wrap it. */
function bind(status: AgentStatus, model?: string): ResolveAgentResult {
  const check = modelArgsFor(status, model);
  if (!check.ok) return { ok: false, reason: "unknown-model", message: check.message };
  return { ok: true, agent: createCliAgent(status, model) };
}
