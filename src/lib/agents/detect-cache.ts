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

let cache: Promise<AgentStatus[]> | null = null;

function remember(pending: Promise<AgentStatus[]>): Promise<AgentStatus[]> {
  cache = pending;
  pending.catch(() => {
    if (cache === pending) cache = null;
  });
  return pending;
}

/** Detected agents, probing at most once per process. */
export function detectAgents(): Promise<AgentStatus[]> {
  if (cache !== null) return cache;
  return remember(detect());
}

/** Probe again now and replace the memo with the new round. */
export function rescan(): Promise<AgentStatus[]> {
  return remember(detect());
}

/** Invalidate detection without synchronously probing every CLI. */
export function invalidateAgentCache(): void {
  cache = null;
}
