"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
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
import type { DetectedAgent } from "@/lib/agents/detect";
import { readAgents } from "@/lib/agents/agents-client";
import { AGENTS } from "@/lib/agents/catalog";
import { describeFailure } from "@/lib/http/action-result";

/** A detected coding Agent, as /api/agents reports it. */
export type Agent = DetectedAgent;

/** Changing one feature profile's saved selection. */
export type AgentSetters = {
  agent: (id: string) => void;
  model: (model: string) => void;
  effort: (effort: string) => void;
};

/**
 * One feature profile's Agent, as a surface that runs one needs it: the
 * detected list, what will run, how to change it, and whether anything can.
 */
export type AgentChoice = {
  /** `null` while detection is in flight. */
  agents: Agent[] | null;
  selection: AgentSelection;
  set: AgentSetters;
  /**
   * An Agent is selected. `resolveAgentSelection` selects only an available
   * Agent, so this is also "an Agent is available".
   */
  canRun: boolean;
  /** Why nothing can run, once detection has answered; `null` otherwise. */
  unavailableReason: string | null;
};

function orList(items: readonly string[]): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/**
 * The one "no Agent can run" message, worded from the catalog so it names
 * every way to get one: a CLI on PATH, or an API Agent's key.
 */
export const NO_AGENT_MESSAGE = (() => {
  const binaries = AGENTS.flatMap((entry) =>
    entry.transport === "cli" && entry.binary ? [entry.binary] : [],
  );
  const apis = AGENTS.flatMap((entry) => (entry.api ? [entry.api] : []));
  const ways = [
    ...(binaries.length > 0 ? [`install ${orList(binaries)} on PATH`] : []),
    ...(apis.length > 0
      ? [
          `save a ${orList(apis.map((api) => api.providerName))} API key in Model setup (or set ${orList(apis.map((api) => api.credentialEnv))})`,
        ]
      : []),
  ];
  return `No Agent available: ${ways.join(", or ")}.`;
})();

const DETECTION = "Agent detection";

/**
 * A picker-less action's Agent, read once: the profile's selection when one
 * can run, else why none can. A failed detection request is named as such,
 * never reported as "no Agent installed".
 */
export async function readAgentChoice(
  profile: AgentFeatureProfile = "generation",
): Promise<
  { ok: true; selection: AgentSelection } | { ok: false; reason: string }
> {
  const result = await readAgents();
  if (!result.ok) {
    return { ok: false, reason: describeFailure(result, DETECTION) };
  }
  const selection = resolveAgentSelection(
    result.data.agents,
    readAgentPreferences(),
    profile,
  );
  return selection.agentId
    ? { ok: true, selection }
    : { ok: false, reason: NO_AGENT_MESSAGE };
}

type AgentProfileSelections = Record<AgentFeatureProfile, AgentSelection>;

export type AgentSettings = {
  agents: Agent[] | null;
  selections: AgentProfileSelections;
  setAgentId: (profile: AgentFeatureProfile, id: string) => void;
  setModel: (profile: AgentFeatureProfile, model: string) => void;
  setEffort: (profile: AgentFeatureProfile, effort: string) => void;
  /**
   * Re-probe (after a credential change). Answers the failure, worded, or
   * `null`, so the control that asked can say its own action failed.
   */
  refreshAgents: () => Promise<string | null>;
  /** The last detection request's failure, worded. */
  loadError: string | null;
};

/**
 * `rescan` asks the server to re-probe on mount instead of reading its
 * process-lifetime memo, for the surface whose job is to show what the
 * installed CLIs offer right now (Model setup): a CLI upgraded while the
 * server runs is otherwise invisible until a restart.
 */
export function useAgentSettings(
  enabled = true,
  { rescan = false }: { rescan?: boolean } = {},
): AgentSettings {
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

  // A rescan is never shared with a mount's read (`readAgents`), so it sees
  // the credential change that prompted it.
  const refreshAgents = useCallback(async () => {
    const result = await readAgents({ rescan: true });
    if (!result.ok) {
      const message = describeFailure(result, DETECTION);
      setLoadError(message);
      return message;
    }
    setAgents(result.data.agents);
    setLoadError(null);
    return null;
  }, []);

  // Concurrent mounts share one detection request (`readAgents`).
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void readAgents({ rescan }).then((result) => {
      if (cancelled) return;
      setAgents(result.ok ? result.data.agents : []);
      setLoadError(result.ok ? null : describeFailure(result, DETECTION));
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, rescan]);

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

/**
 * One profile's {@link AgentChoice} out of the settings every profile shares,
 * with setters stable per profile. A surface that needs two profiles (Planning
 * surveys with one and writes Pages with another) calls this twice over one
 * {@link useAgentSettings}, so both come from one detection read.
 */
export function useProfileAgent(
  settings: AgentSettings,
  profile: AgentFeatureProfile,
): AgentChoice {
  const {
    agents,
    loadError,
    setAgentId: setProfileAgentId,
    setModel: setProfileModel,
    setEffort: setProfileEffort,
  } = settings;
  const selection = settings.selections[profile];
  const set = useMemo<AgentSetters>(
    () => ({
      agent: (id) => setProfileAgentId(profile, id),
      model: (model) => setProfileModel(profile, model),
      effort: (effort) => setProfileEffort(profile, effort),
    }),
    [profile, setProfileAgentId, setProfileModel, setProfileEffort],
  );
  const canRun = selection.agentId !== "";
  return {
    agents: profile === "workspaceAsk" && agents ? agents.filter(agent => agent.transport === "api") : agents,
    selection,
    set,
    canRun,
    // A failed detection request is why nothing can run; it is not "no Agent
    // installed".
    unavailableReason:
      agents === null || canRun ? null : (loadError ?? NO_AGENT_MESSAGE),
  };
}

/** One feature profile's Agent choice. */
export function useAgents(
  options: {
    profile?: AgentFeatureProfile;
    enabled?: boolean;
  } = {},
): AgentChoice {
  return useProfileAgent(
    useAgentSettings(options.enabled ?? true),
    options.profile ?? "generation",
  );
}
