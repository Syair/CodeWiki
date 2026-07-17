"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { AgentModelConfig } from "@/lib/agents/catalog";
import {
  parseAgentPreferences,
  readAgentPreferences,
  readAgentPreferencesSnapshot,
  resolveAgentSelection,
  subscribeAgentPreferences,
  withPreferredAgent,
  withPreferredModel,
  writeAgentPreferences,
} from "@/lib/agents/preferences";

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

/** Resolve a non-picker action (such as selection Expansion) through the same
 * browser-wide Agent/model preference as the picker-backed surfaces. */
export function readGlobalAgentSelection(agents: readonly Agent[]) {
  return resolveAgentSelection(agents, readAgentPreferences());
}

/**
 * Load the detected Agents and resolve the browser-wide Agent/model defaults,
 * falling back to the first available Agent. `enabled` gates the fetch so
 * modals only load on open; flipping it back on refetches (Agents can appear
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const rawPreferences = useSyncExternalStore(
    subscribeAgentPreferences,
    readAgentPreferencesSnapshot,
    () => "",
  );
  const preferences = useMemo(
    () => parseAgentPreferences(rawPreferences),
    [rawPreferences],
  );
  const { agentId, model } = resolveAgentSelection(agents ?? [], preferences);

  // A model choice belongs to its Agent. Switching restores that provider's
  // previous choice rather than leaking one provider's id into another.
  const setAgentId = useCallback((id: string) => {
    writeAgentPreferences(withPreferredAgent(readAgentPreferences(), id));
  }, []);
  const setModel = useCallback(
    (nextModel: string) => {
      if (!agentId) return;
      const current = withPreferredAgent(readAgentPreferences(), agentId);
      writeAgentPreferences(withPreferredModel(current, agentId, nextModel));
    },
    [agentId],
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchAgents()
      .then((list) => {
        if (cancelled) return;
        setAgents(list);
        setLoadError(null);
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
