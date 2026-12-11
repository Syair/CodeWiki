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
import { testModelEndpoint } from "./test-endpoint";

let cache: Promise<AgentStatus[]> | null = null;

function remember(pending: Promise<AgentStatus[]>): Promise<AgentStatus[]> {
  cache = pending;
  pending.catch(() => {
    if (cache === pending) cache = null;
  });
  return pending;
}

/**
 * An API Agent the e2e profile points at its stub is available, read on each
 * call since a spec starts and stops the stub after the memo is taken.
 */
async function withTestEndpoints(pending: Promise<AgentStatus[]>): Promise<AgentStatus[]> {
  const agents = await pending;
  return Promise.all(agents.map(async (agent) => agent.api && await testModelEndpoint(agent.api.provider)
    ? { ...agent, available: true, api: { ...agent.api, credentialSource: "stored" as const } }
    : agent));
}

/** Detected agents, probing at most once per process. */
export function detectAgents(): Promise<AgentStatus[]> {
  return withTestEndpoints(cache ?? remember(detect()));
}

/** Probe again now and replace the memo with the new round. */
export function rescan(): Promise<AgentStatus[]> {
  return withTestEndpoints(remember(detect()));
}

/** Invalidate detection without synchronously probing every CLI. */
export function invalidateAgentCache(): void {
  cache = null;
}
