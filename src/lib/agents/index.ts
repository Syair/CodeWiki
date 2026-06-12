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
 */

import { detect, type AgentStatus } from "./detect";

export { AGENTS, type Agent } from "./catalog";
export { invokeAgent, type InvokeOptions } from "./invoke";
export {
  collectAgentOutput,
  AgentOutputLimitError,
  type CollectOptions,
  type CollectResult,
} from "./collect";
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
