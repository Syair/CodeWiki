"use client";

import { useEffect, useState } from "react";
import type { AgentModelConfig } from "@/lib/agents/catalog";

/** A detected coding-agent CLI, as /api/agents reports it. */
export type Agent = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path?: string | null;
  version?: string | null;
  /** The agent's `--model` selector, if it offers one. */
  model?: AgentModelConfig;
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
  /** Selected `--model` for the current agent ("" = the CLI's own default). */
  model: string;
  setModel: (model: string) => void;
  loadError: string | null;
} {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentIdState] = useState("");
  const [model, setModel] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  // Switching agents clears the model — a selection for one CLI is meaningless
  // for another (the allowlists differ, and the server rejects a stray id).
  const setAgentId = (id: string) => {
    setAgentIdState((prev) => {
      if (prev !== id) setModel("");
      return id;
    });
  };

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchAgents()
      .then((list) => {
        if (cancelled) return;
        setAgents(list);
        const first = list.find((a) => a.available);
        if (first) setAgentIdState((id) => id || first.id);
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

  return { agents, agentId, setAgentId, model, setModel, loadError };
}
