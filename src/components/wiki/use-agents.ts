"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  AgentEffortConfig,
  AgentModelConfig,
} from "@/lib/agents/catalog";
import {
  AGENT_FEATURE_PROFILES,
  type AgentFeatureProfile,
  type AgentSelection,
  parseAgentPreferences,
  readAgentPreferences,
  readAgentPreferencesSnapshot,
  resolveAgentSelection,
  subscribeAgentPreferences,
  withPreferredAgent,
  withPreferredEffort,
  withPreferredModel,
  writeAgentPreferences,
} from "@/lib/agents/preferences";
import { getJson } from "@/lib/http/action-result";

/** A detected coding-agent CLI, as /api/agents reports it. */
export type Agent = {
  id: string;
  name: string;
  transport: "cli" | "api";
  binary: string | null;
  available: boolean;
  path?: string | null;
  version?: string | null;
  model?: AgentModelConfig;
  modelCompatibility?: {
    source: "static" | "runtime" | "cli-default";
    warning?: string;
  };
  effort?: AgentEffortConfig;
  api?: {
    provider: "deepseek";
    baseUrl: string;
    credentialEnv: string;
    defaultModel: string;
    credentialSource: "environment" | "stored" | null;
  };
};

let inFlightAgentRequest: Promise<Agent[]> | null = null;

/**
 * Detection is a read like any other, so it goes through the shared
 * `getJson` — but this is the one client that still *throws*: its two callers
 * (the mount effect and the explicit rescan) both turn a failure into the same
 * `loadError` string, and the rescan's promise rejection is what tells the
 * settings screen its button failed.
 */
async function readAgents(query: string): Promise<Agent[]> {
  const result = await getJson<{ agents: Agent[] }>(`/api/agents${query}`);
  if (!result.ok) {
    throw new Error(
      // The bare status line was the whole message before; keep naming
      // detection so the surfaced string still says what failed.
      result.status === undefined
        ? result.error
        : `Agent detection failed (${result.status})`,
    );
  }
  return result.data.agents;
}

export async function fetchAgents(rescan = false): Promise<Agent[]> {
  if (rescan) return readAgents("?rescan=1");
  if (!inFlightAgentRequest) {
    inFlightAgentRequest = readAgents("").finally(() => {
      inFlightAgentRequest = null;
    });
  }
  return inFlightAgentRequest;
}

/** Resolve a picker-less action through its feature profile. */
export function readAgentSelection(
  agents: readonly Agent[],
  profile: AgentFeatureProfile = "generation",
) {
  return resolveAgentSelection(agents, readAgentPreferences(), profile);
}

export type AgentProfileSelections = Record<AgentFeatureProfile, AgentSelection>;

export function useAgentSettings(enabled = true): {
  agents: Agent[] | null;
  selections: AgentProfileSelections;
  setAgentId: (profile: AgentFeatureProfile, id: string) => void;
  setModel: (profile: AgentFeatureProfile, model: string) => void;
  setEffort: (profile: AgentFeatureProfile, effort: string) => void;
  refreshAgents: () => Promise<void>;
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
  const selections = useMemo(
    () =>
      Object.fromEntries(
        AGENT_FEATURE_PROFILES.map(({ id }) => [
          id,
          resolveAgentSelection(agents ?? [], preferences, id),
        ]),
      ) as AgentProfileSelections,
    [agents, preferences],
  );

  const setAgentId = useCallback(
    (profile: AgentFeatureProfile, id: string) => {
      writeAgentPreferences(
        withPreferredAgent(readAgentPreferences(), id, profile),
      );
    },
    [],
  );
  const setModel = useCallback(
    (profile: AgentFeatureProfile, nextModel: string) => {
      const agentId = selections[profile].agentId;
      if (!agentId) return;
      const current = withPreferredAgent(
        readAgentPreferences(),
        agentId,
        profile,
      );
      writeAgentPreferences(
        withPreferredModel(current, agentId, nextModel, profile),
      );
    },
    [selections],
  );
  const setEffort = useCallback(
    (profile: AgentFeatureProfile, nextEffort: string) => {
      const { agentId, model } = selections[profile];
      if (!agentId || !model) return;
      const current = withPreferredAgent(
        readAgentPreferences(),
        agentId,
        profile,
      );
      writeAgentPreferences(
        withPreferredEffort(
          current,
          agentId,
          model,
          nextEffort,
          profile,
        ),
      );
    },
    [selections],
  );

  const refreshAgents = useCallback(async () => {
    try {
      const list = await fetchAgents(true);
      setAgents(list);
      setLoadError(null);
    } catch (error) {
      setLoadError(`Could not refresh Agents: ${String(error)}`);
      throw error;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchAgents()
      .then((list) => {
        if (cancelled) return;
        setAgents(list);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setAgents([]);
        setLoadError(`Could not load agents: ${String(error)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return {
    agents,
    selections,
    setAgentId,
    setModel,
    setEffort,
    refreshAgents,
    loadError,
  };
}

/** One feature-scoped selection with stable setters. */
export function useAgents(
  options: {
    profile?: AgentFeatureProfile;
    enabled?: boolean;
  } = {},
): {
  agents: Agent[] | null;
  agentId: string;
  setAgentId: (id: string) => void;
  model: string;
  setModel: (model: string) => void;
  effort: string;
  setEffort: (effort: string) => void;
  loadError: string | null;
} {
  const profile = options.profile ?? "generation";
  const settings = useAgentSettings(options.enabled ?? true);
  const selection = settings.selections[profile];
  const {
    setAgentId: setProfileAgentId,
    setModel: setProfileModel,
    setEffort: setProfileEffort,
  } = settings;
  const setAgentId = useCallback(
    (id: string) => setProfileAgentId(profile, id),
    [profile, setProfileAgentId],
  );
  const setModel = useCallback(
    (model: string) => setProfileModel(profile, model),
    [profile, setProfileModel],
  );
  const setEffort = useCallback(
    (effort: string) => setProfileEffort(profile, effort),
    [profile, setProfileEffort],
  );

  return {
    agents: settings.agents,
    ...selection,
    setAgentId,
    setModel,
    setEffort,
    loadError: settings.loadError,
  };
}
