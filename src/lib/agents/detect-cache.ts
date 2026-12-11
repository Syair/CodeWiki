/**
 * The process-lifetime memo around {@link detect}.
 *
 * Detection spawns a `--version` probe for every CLI agent on the catalog, so
 * it must run once per process. Holding the in-flight *promise* rather than the
 * result means concurrent first-callers share one probe round instead of
 * racing several; a rejected detection is dropped so the next caller retries
 * rather than inheriting a pinned failure.
 */

import { detect, type AgentStatus } from "./detect";
import { testEndpointsEnabled } from "./test-endpoint";

let cache: Promise<AgentStatus[]> | null = null;

function remember(pending: Promise<AgentStatus[]>): Promise<AgentStatus[]> {
  cache = pending;
  pending.catch(() => {
    if (cache === pending) cache = null;
  });
  return pending;
}

/**
 * Under the e2e profile a spec starts and stops its model stub after the memo
 * is taken, so API Agents are detected again on each read. The CLI probes
 * stay memoized.
 */
async function withCurrentApiAgents(pending: Promise<AgentStatus[]>): Promise<AgentStatus[]> {
  const agents = await pending;
  if (!testEndpointsEnabled()) return agents;
  const api = new Map((await detect("api")).map((agent) => [agent.id, agent]));
  return agents.map((agent) => api.get(agent.id) ?? agent);
}

/** Detected agents, probing at most once per process. */
export function detectAgents(): Promise<AgentStatus[]> {
  return withCurrentApiAgents(cache ?? remember(detect()));
}

/** Probe again now and replace the memo with the new round. */
export function rescan(): Promise<AgentStatus[]> {
  return remember(detect());
}

/** Invalidate detection without synchronously probing every CLI. */
export function invalidateAgentCache(): void {
  cache = null;
}
