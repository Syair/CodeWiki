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

export { AGENTS, type AgentCatalogEntry } from "./catalog";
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
 * Resolve a catalog id to an invokable {@link Agent}, or the reason it can't
 * be: `unknown` (no such id) / `unavailable` (found but not on PATH). This
 * collapses the detect → find-by-id → availability-check → `createCliAgent`
 * boilerplate that every generation route repeated. Callers map the neutral
 * `reason` to their own error surface (e.g. `outline-ops` → not-found /
 * conflict), so this stays decoupled from any one transport's status codes.
 */
export type ResolveAgentResult =
  | { ok: true; agent: Agent }
  | { ok: false; reason: "unknown" | "unavailable"; message: string };

export function resolveAgent(agentId: string): ResolveAgentResult {
  const status = detectAgents().find((a) => a.id === agentId);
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
  return { ok: true, agent: createCliAgent(status) };
}
