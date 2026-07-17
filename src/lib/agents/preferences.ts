import {
  AGENTS,
  type AgentCatalogEntry,
  type AgentModelConfig,
} from "./catalog";

export const AGENT_PREFERENCES_STORAGE_KEY = "codewiki-agent-preferences";
const AGENT_PREFERENCES_CHANGE_EVENT = "codewiki-agent-preferences-change";
const PREFERENCES_VERSION = 1;

/** Browser-wide Agent defaults. Models are keyed by Agent because provider
 * model ids are not interchangeable. */
export type AgentPreferences = {
  version: typeof PREFERENCES_VERSION;
  agentId: string;
  models: Record<string, string>;
};

export type SelectableAgent = {
  id: string;
  available: boolean;
  model?: AgentModelConfig;
};

export type AgentSelection = { agentId: string; model: string };

function emptyPreferences(): AgentPreferences {
  return { version: PREFERENCES_VERSION, agentId: "", models: {} };
}

/** Parse storage defensively. A malformed or older browser value must never
 * block an Agent picker from rendering. */
export function parseAgentPreferences(raw: string | null): AgentPreferences {
  if (!raw) return emptyPreferences();
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object") return emptyPreferences();
    const record = value as Record<string, unknown>;
    if (record.version !== PREFERENCES_VERSION) return emptyPreferences();

    const models: Record<string, string> = {};
    if (record.models && typeof record.models === "object") {
      for (const [agentId, model] of Object.entries(
        record.models as Record<string, unknown>,
      )) {
        if (typeof model === "string" && model.length > 0) models[agentId] = model;
      }
    }
    return {
      version: PREFERENCES_VERSION,
      agentId: typeof record.agentId === "string" ? record.agentId : "",
      models,
    };
  } catch {
    return emptyPreferences();
  }
}

export function serializeAgentPreferences(preferences: AgentPreferences): string {
  return JSON.stringify(preferences);
}

export function withPreferredAgent(
  preferences: AgentPreferences,
  agentId: string,
): AgentPreferences {
  return { ...preferences, agentId };
}

export function withPreferredModel(
  preferences: AgentPreferences,
  agentId: string,
  model: string,
): AgentPreferences {
  const models = { ...preferences.models };
  if (model) models[agentId] = model;
  else delete models[agentId];
  return { ...preferences, models };
}

/** Resolve stored preferences against what is executable and currently
 * allowlisted. Stale Agent/model ids degrade to the first available Agent and
 * that CLI's own default instead of producing a server-side 400. */
export function resolveAgentSelection(
  agents: readonly SelectableAgent[],
  preferences: AgentPreferences,
): AgentSelection {
  const selected =
    agents.find((agent) => agent.available && agent.id === preferences.agentId) ??
    agents.find((agent) => agent.available);
  if (!selected) return { agentId: "", model: "" };

  const requested = preferences.models[selected.id] ?? "";
  const model = selected.model?.options.some((option) => option.id === requested)
    ? requested
    : "";
  return { agentId: selected.id, model };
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
    return browserStorage()?.getItem(AGENT_PREFERENCES_STORAGE_KEY) ?? inMemorySnapshot;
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

/** Model default for request paths that do not render a picker themselves
 * (Drift, malformed-page repair, graph repair, and selection Expansion). */
export function preferredModelForAgent(
  agentId: string,
  preferences: AgentPreferences = readAgentPreferences(),
  catalog: readonly Pick<AgentCatalogEntry, "id" | "model">[] = AGENTS,
): string {
  const agent = catalog.find((entry) => entry.id === agentId);
  const requested = preferences.models[agentId] ?? "";
  return agent?.model?.options.some((option) => option.id === requested)
    ? requested
    : "";
}
