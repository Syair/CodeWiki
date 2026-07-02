"use client";

import { useEffect, useState } from "react";

/** A detected coding-agent CLI, as /api/agents reports it. */
export type Agent = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path?: string | null;
  version?: string | null;
};

/** One-shot fetch for surfaces that pick an agent at click time. */
export async function fetchAgents(): Promise<Agent[]> {
  const r = await fetch("/api/agents", { cache: "no-store" });
  const d = (await r.json()) as { agents: Agent[] };
  return d.agents;
}

/**
 * Load the detected agents and preselect the first available one — the
 * boilerplate every generation surface repeats. `enabled` gates the fetch so
 * modals only load on open; flipping it back on refetches (agents can appear
 * or vanish from PATH between opens).
 */
export function useAgents(enabled = true): {
  agents: Agent[] | null;
  agentId: string;
  setAgentId: (id: string) => void;
  loadError: string | null;
} {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchAgents()
      .then((list) => {
        if (cancelled) return;
        setAgents(list);
        const first = list.find((a) => a.available);
        if (first) setAgentId((id) => id || first.id);
      })
      .catch((err) => {
        if (cancelled) return;
        setAgents([]);
        setLoadError(`Could not load agents: ${String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { agents, agentId, setAgentId, loadError };
}
