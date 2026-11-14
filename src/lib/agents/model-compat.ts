import type {
  AgentCatalogEntry,
  AgentEffortId,
  AgentModelConfig,
  AgentModelOption,
} from "./catalog";

export type ModelCompatibilitySource =
  | "static"
  | "runtime"
  | "cli-default";

type RuntimeModelCompatibility = {
  model: AgentModelConfig | undefined;
  source: ModelCompatibilitySource;
  warning?: string;
};

type CodexRuntimeModel = {
  slug?: unknown;
  display_name?: unknown;
  visibility?: unknown;
  supported_reasoning_levels?: unknown;
};

/**
 * A runtime-reported slug reaches argv, and on Windows that argv passes
 * through cmd.exe (detect.ts `spawnSpecFor`). Only plain model tokens are
 * admitted, so a slug can never carry shell syntax.
 */
const ARGV_SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isArgvSafeModelId(id: string): boolean {
  return ARGV_SAFE_MODEL_ID.test(id);
}

function runtimeEfforts(model: CodexRuntimeModel): Set<string> {
  if (!Array.isArray(model.supported_reasoning_levels)) return new Set();
  return new Set(
    model.supported_reasoning_levels.flatMap((level) => {
      if (!level || typeof level !== "object") return [];
      const effort = (level as Record<string, unknown>).effort;
      return typeof effort === "string" ? [effort] : [];
    }),
  );
}

function cliDefaultOnly(
  model: AgentModelConfig | undefined,
): RuntimeModelCompatibility {
  return {
    model: model ? { ...model, options: [] } : undefined,
    source: "cli-default",
    warning:
      "Pinned model discovery is unavailable for this CLI. CodeWiki will use the CLI default; upgrade or restart the CLI to restore model choices.",
  };
}

/**
 * The models the installed CLI reports, in its own order. The CLI is the
 * authority on which models exist and which efforts each takes, so a model it
 * adds shows up without a catalog edit; the catalog contributes only labels
 * and the effort argv, and an effort with no argv here is not offered. A
 * runtime that cannot report its catalog gets no pinned choices: omitting
 * --model lets the CLI choose a compatible default.
 */
export function filterModelConfigForRuntime(
  entry: Pick<AgentCatalogEntry, "model" | "modelDiscovery" | "effort">,
  rawCatalog: string | null,
): RuntimeModelCompatibility {
  if (!entry.modelDiscovery) {
    return { model: entry.model, source: "static" };
  }
  if (!entry.model) {
    return { model: undefined, source: "runtime" };
  }
  if (!rawCatalog) return cliDefaultOnly(entry.model);

  try {
    const parsed = JSON.parse(rawCatalog) as Record<string, unknown>;
    if (!Array.isArray(parsed.models)) return cliDefaultOnly(entry.model);

    const known = new Map(entry.model.options.map((option) => [option.id, option]));
    const offerable = new Set(entry.effort?.options.map((option) => option.id));
    const seen = new Set<string>();
    const options: AgentModelOption[] = [];
    for (const value of parsed.models) {
      if (!value || typeof value !== "object") continue;
      const model = value as CodexRuntimeModel;
      if (typeof model.slug !== "string" || model.visibility === "hide") continue;
      if (!isArgvSafeModelId(model.slug) || seen.has(model.slug)) continue;
      seen.add(model.slug);
      const efforts = [...runtimeEfforts(model)].filter((effort) =>
        offerable.has(effort as AgentEffortId),
      ) as AgentEffortId[];
      const label =
        known.get(model.slug)?.label ??
        (typeof model.display_name === "string" && model.display_name.trim()
          ? model.display_name.trim()
          : model.slug);
      options.push({
        id: model.slug,
        label,
        ...(efforts.length > 0 ? { efforts } : {}),
      });
    }

    return {
      model: { ...entry.model, options },
      source: "runtime",
      ...(options.length === 0
        ? {
            warning:
              "This CLI reports no compatible pinned models. CodeWiki will use the CLI default.",
          }
        : {}),
    };
  } catch {
    return cliDefaultOnly(entry.model);
  }
}
