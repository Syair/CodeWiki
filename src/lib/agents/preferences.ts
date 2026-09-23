import {
  AGENTS,
  type AgentCatalogEntry,
  type AgentModelConfig,
} from "./catalog";

export const AGENT_PREFERENCES_STORAGE_KEY = "codewiki-agent-preferences";
const AGENT_PREFERENCES_CHANGE_EVENT = "codewiki-agent-preferences-change";
const PREFERENCES_VERSION = 3;

export const AGENT_FEATURE_PROFILES = [
  {
    id: "planning",
    label: "Planning & survey",
    shortLabel: "Planning",
    description:
      "Codebase survey, structure proposals, Coverage, Area planning, Discovery, and re-proposals.",
    recommendation:
      "Use your strongest model here. High effort suits first-time bootstrap; Medium is usually enough for established wikis.",
  },
  {
    id: "generation",
    label: "Page writing",
    shortLabel: "Writing",
    description:
      "New pages, approved planning batches, and content expanded from a selection.",
    recommendation:
      "Codex defaults to GPT-6 Sol at Low effort: in a blinded trial it kept the prior writer's accuracy at about 2.5× its speed (ADR-0058). Higher effort mostly adds time.",
  },
  {
    id: "maintenance",
    label: "Maintenance",
    shortLabel: "Maintenance",
    description:
      "Categorization, stale-page refresh, regeneration, malformed-page repair, and graph repair.",
    recommendation:
      "Use Low or Medium effort unless the repair requires structural judgment.",
  },
  {
    id: "ask",
    label: "Ask",
    shortLabel: "Ask",
    description:
      "The Ask overlay: conversational answers that span pages, quoting page bodies and linking to pages (ADR-0052).",
    recommendation:
      "A fast middle-tier model at Low or Medium effort keeps chat turns responsive.",
  },
] as const;

export type AgentFeatureProfile = (typeof AGENT_FEATURE_PROFILES)[number]["id"];

export type AgentProfilePreferences = {
  agentId: string;
  /** Models are keyed by Agent because provider ids are not interchangeable. */
  models: Record<string, string>;
  /** Effort is remembered per Agent and model because support differs by tier. */
  efforts: Record<string, Record<string, string>>;
};

export type AgentPreferences = {
  version: typeof PREFERENCES_VERSION;
  profiles: Record<AgentFeatureProfile, AgentProfilePreferences>;
};

export type SelectableAgent = {
  id: string;
  available: boolean;
  model?: AgentModelConfig;
};

export type AgentSelection = { agentId: string; model: string; effort: string };

/**
 * CodeWiki's starting selection for a profile (ADR-0058). It fills only what
 * the user has not chosen: an unset Agent, or an unset model/effort for the
 * default Agent. An explicit "Provider default" is stored as "" and wins, and
 * every value still passes the runtime allowlist, so a CLI that does not offer
 * the model degrades to its own default instead of failing the run.
 */
export const PROFILE_DEFAULTS: Partial<
  Record<AgentFeatureProfile, AgentSelection>
> = {
  generation: { agentId: "codex", model: "gpt-6-sol", effort: "low" },
};

/** The stored model for an Agent, or the profile default when none is stored. */
function wantedModel(
  preferences: AgentPreferences,
  profile: AgentFeatureProfile,
  agentId: string,
): string {
  const models = preferences.profiles[profile].models;
  if (Object.hasOwn(models, agentId)) return models[agentId];
  const fallback = PROFILE_DEFAULTS[profile];
  return fallback?.agentId === agentId ? fallback.model : "";
}

/** The stored effort for an Agent's model, or the profile default for it. */
function wantedEffort(
  preferences: AgentPreferences,
  profile: AgentFeatureProfile,
  agentId: string,
  model: string,
): string {
  const efforts = preferences.profiles[profile].efforts[agentId];
  if (efforts && Object.hasOwn(efforts, model)) return efforts[model];
  const fallback = PROFILE_DEFAULTS[profile];
  return fallback?.agentId === agentId && fallback.model === model
    ? fallback.effort
    : "";
}

function emptyProfile(): AgentProfilePreferences {
  return { agentId: "", models: {}, efforts: {} };
}

function emptyPreferences(): AgentPreferences {
  return {
    version: PREFERENCES_VERSION,
    profiles: {
      planning: emptyProfile(),
      generation: emptyProfile(),
      maintenance: emptyProfile(),
      ask: emptyProfile(),
    },
  };
}

function parseProfile(value: unknown): AgentProfilePreferences {
  if (!value || typeof value !== "object") return emptyProfile();
  const record = value as Record<string, unknown>;
  const models: Record<string, string> = {};
  if (record.models && typeof record.models === "object") {
    for (const [agentId, model] of Object.entries(
      record.models as Record<string, unknown>,
    )) {
      // "" is a deliberate "Provider default" choice that overrides
      // PROFILE_DEFAULTS, so it is kept rather than dropped as empty.
      if (typeof model === "string") models[agentId] = model;
    }
  }

  const efforts: Record<string, Record<string, string>> = {};
  if (record.efforts && typeof record.efforts === "object") {
    for (const [agentId, values] of Object.entries(
      record.efforts as Record<string, unknown>,
    )) {
      if (!values || typeof values !== "object") continue;
      const perModel: Record<string, string> = {};
      for (const [model, effort] of Object.entries(
        values as Record<string, unknown>,
      )) {
        if (typeof effort === "string") perModel[model] = effort;
      }
      if (Object.keys(perModel).length > 0) efforts[agentId] = perModel;
    }
  }

  return {
    agentId: typeof record.agentId === "string" ? record.agentId : "",
    models,
    efforts,
  };
}

/** Parse storage defensively and migrate the former one-global-default shape
 * into every feature profile. That preserves behavior until the user chooses
 * deliberately different planning, writing, and maintenance settings. */
export function parseAgentPreferences(raw: string | null): AgentPreferences {
  if (!raw) return emptyPreferences();
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object") return emptyPreferences();
    const record = value as Record<string, unknown>;

    if (record.version === PREFERENCES_VERSION) {
      const profiles =
        record.profiles && typeof record.profiles === "object"
          ? (record.profiles as Record<string, unknown>)
          : {};
      return {
        version: PREFERENCES_VERSION,
        profiles: {
          planning: parseProfile(profiles.planning),
          generation: parseProfile(profiles.generation),
          maintenance: parseProfile(profiles.maintenance),
          // A stored v3 blob predating the Ask profile simply lacks the key;
          // parseProfile(undefined) yields the empty profile, which resolves
          // to "first available agent" — so no version bump (ADR-0052).
          ask: parseProfile(profiles.ask),
        },
      };
    }

    if (record.version === 1 || record.version === 2) {
      const migrated = parseProfile(record);
      return {
        version: PREFERENCES_VERSION,
        profiles: {
          planning: structuredCloneProfile(migrated),
          generation: structuredCloneProfile(migrated),
          maintenance: structuredCloneProfile(migrated),
          ask: structuredCloneProfile(migrated),
        },
      };
    }

    return emptyPreferences();
  } catch {
    return emptyPreferences();
  }
}

function structuredCloneProfile(
  profile: AgentProfilePreferences,
): AgentProfilePreferences {
  return {
    agentId: profile.agentId,
    models: { ...profile.models },
    efforts: Object.fromEntries(
      Object.entries(profile.efforts).map(([agentId, values]) => [
        agentId,
        { ...values },
      ]),
    ),
  };
}

function serializeAgentPreferences(preferences: AgentPreferences): string {
  return JSON.stringify(preferences);
}

function withProfile(
  preferences: AgentPreferences,
  profile: AgentFeatureProfile,
  update: (current: AgentProfilePreferences) => AgentProfilePreferences,
): AgentPreferences {
  return {
    ...preferences,
    profiles: {
      ...preferences.profiles,
      [profile]: update(preferences.profiles[profile]),
    },
  };
}

export function withPreferredAgent(
  preferences: AgentPreferences,
  agentId: string,
  profile: AgentFeatureProfile = "generation",
): AgentPreferences {
  return withProfile(preferences, profile, (current) => ({
    ...current,
    agentId,
  }));
}

export function withPreferredModel(
  preferences: AgentPreferences,
  agentId: string,
  model: string,
  profile: AgentFeatureProfile = "generation",
): AgentPreferences {
  return withProfile(preferences, profile, (current) => {
    return { ...current, models: { ...current.models, [agentId]: model } };
  });
}

export function withPreferredEffort(
  preferences: AgentPreferences,
  agentId: string,
  model: string,
  effort: string,
  profile: AgentFeatureProfile = "generation",
): AgentPreferences {
  if (!model) return preferences;
  return withProfile(preferences, profile, (current) => {
    const efforts = { ...current.efforts };
    efforts[agentId] = { ...(efforts[agentId] ?? {}), [model]: effort };
    return { ...current, efforts };
  });
}

/** Resolve one feature profile against executable, currently allowlisted
 * agents. Stale values degrade to the profile default Agent, then the first
 * available Agent, and to CLI defaults for model and effort. */
export function resolveAgentSelection(
  agents: readonly SelectableAgent[],
  preferences: AgentPreferences,
  profile: AgentFeatureProfile = "generation",
): AgentSelection {
  const saved = preferences.profiles[profile];
  const available = (id: string | undefined) =>
    agents.find((agent) => agent.available && agent.id === id);
  const selected =
    available(saved.agentId) ??
    available(PROFILE_DEFAULTS[profile]?.agentId) ??
    agents.find((agent) => agent.available);
  if (!selected) return { agentId: "", model: "", effort: "" };

  const requested = wantedModel(preferences, profile, selected.id);
  const model = selected.model?.options.some((option) => option.id === requested)
    ? requested
    : "";
  const modelOption = selected.model?.options.find((option) => option.id === model);
  const requestedEffort = model
    ? wantedEffort(preferences, profile, selected.id, model)
    : "";
  const effort = modelOption?.efforts?.includes(
    requestedEffort as NonNullable<typeof modelOption.efforts>[number],
  )
    ? requestedEffort
    : "";
  return { agentId: selected.id, model, effort };
}

let inMemorySnapshot = "";

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Raw-string snapshot for useSyncExternalStore. Strings give React a stable
 * identity while still reflecting same-tab and cross-tab writes. */
export function readAgentPreferencesSnapshot(): string {
  try {
    return (
      browserStorage()?.getItem(AGENT_PREFERENCES_STORAGE_KEY) ?? inMemorySnapshot
    );
  } catch {
    return inMemorySnapshot;
  }
}

export function readAgentPreferences(): AgentPreferences {
  return parseAgentPreferences(readAgentPreferencesSnapshot());
}

export function writeAgentPreferences(preferences: AgentPreferences): void {
  const raw = serializeAgentPreferences(preferences);
  inMemorySnapshot = raw;
  try {
    browserStorage()?.setItem(AGENT_PREFERENCES_STORAGE_KEY, raw);
  } catch {
    // Storage can be unavailable in private/locked-down contexts. The module
    // snapshot still keeps every picker in this tab synchronized.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AGENT_PREFERENCES_CHANGE_EVENT));
  }
}

export function subscribeAgentPreferences(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("storage", onChange);
  window.addEventListener(AGENT_PREFERENCES_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(AGENT_PREFERENCES_CHANGE_EVENT, onChange);
  };
}

/** Validated model for picker-less paths. */
export function preferredModelForAgent(
  agentId: string,
  preferences: AgentPreferences = readAgentPreferences(),
  catalog: readonly Pick<AgentCatalogEntry, "id" | "model">[] = AGENTS,
  profile: AgentFeatureProfile = "generation",
): string {
  const agent = catalog.find((entry) => entry.id === agentId);
  const requested = wantedModel(preferences, profile, agentId);
  return agent?.model?.options.some((option) => option.id === requested)
    ? requested
    : "";
}

/** Validated effort for picker-less paths. */
export function preferredEffortForAgent(
  agentId: string,
  model: string,
  preferences: AgentPreferences = readAgentPreferences(),
  catalog: readonly Pick<AgentCatalogEntry, "id" | "model">[] = AGENTS,
  profile: AgentFeatureProfile = "generation",
): string {
  if (!model) return "";
  const modelOption = catalog
    .find((entry) => entry.id === agentId)
    ?.model?.options.find((option) => option.id === model);
  const requested = wantedEffort(preferences, profile, agentId, model);
  return modelOption?.efforts?.includes(
    requested as NonNullable<typeof modelOption.efforts>[number],
  )
    ? requested
    : "";
}
