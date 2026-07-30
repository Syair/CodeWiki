import type {
  AgentCatalogEntry,
  AgentEffortId,
  AgentModelConfig,
} from "./catalog";

export type ModelCompatibilitySource =
  | "static"
  | "runtime"
  | "cli-default";

export type RuntimeModelCompatibility = {
  model: AgentModelConfig | undefined;
  source: ModelCompatibilitySource;
  warning?: string;
};

type CodexRuntimeModel = {
  slug?: unknown;
  visibility?: unknown;
  supported_reasoning_levels?: unknown;
};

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
 * Intersect CodeWiki's fixed, argv-safe model allowlist with the model catalog
 * reported by the installed CLI. A runtime that cannot report its catalog gets
 * no pinned choices: omitting --model lets the CLI choose a compatible default.
 */
export function filterModelConfigForRuntime(
  entry: Pick<AgentCatalogEntry, "model" | "modelDiscovery">,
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

    const runtime = new Map<string, CodexRuntimeModel>();
    for (const value of parsed.models) {
      if (!value || typeof value !== "object") continue;
      const model = value as CodexRuntimeModel;
      if (typeof model.slug !== "string" || model.visibility === "hide") continue;
      runtime.set(model.slug, model);
    }

    const options = entry.model.options.flatMap((option) => {
      const runtimeModel = runtime.get(option.id);
      if (!runtimeModel) return [];
      if (!option.efforts) return [option];
      const supported = runtimeEfforts(runtimeModel);
      const efforts = option.efforts.filter((effort) =>
        supported.has(effort),
      ) as readonly AgentEffortId[];
      return [{ ...option, efforts }];
    });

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
