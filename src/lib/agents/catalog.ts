/**
 * Catalog of the Agents the app knows how to drive: local coding-agent CLIs
 * and API Agents. A new CLI is a single object literal here. A new API Agent
 * is a literal plus its provider's model adapter, keyed by `api.provider`
 * (resolve.ts); its credential is stored, detected and redacted by that same
 * key (lib/credentials).
 *
 * Each entry describes:
 *   - id          stable identifier used by API callers
 *   - name        human-readable label for UI surfaces
 *   - binary      executable name to look up on PATH (no extension; Windows
 *                 PATHEXT resolution is handled by the detector)
 *   - versionArgs argv tail used to probe the binary's version
 *   - invokeArgs  fixed argv tail for a non-interactive one-shot invocation
 *                 that reads the prompt from stdin
 *   - model       optional CLI-model selector: a flag, where to splice it into
 *                 invokeArgs, and an allowlist of offerable choices
 *
 * The prompt always travels over stdin, never argv. Two Windows realities
 * force this: npm-installed CLIs resolve to `.cmd` shims that Node will only
 * spawn through cmd.exe (CVE-2024-27980 guard), where argv escaping of
 * arbitrary text is unsafe — and the whole command line is capped at ~32K
 * characters, which real prompts (survey context, existing-page lists)
 * can exceed. stdin has neither problem, and because invokeArgs is a fixed
 * allowlisted array, nothing user- or agent-controlled ever reaches a shell.
 *
 * The `--model` selector preserves that invariant. A model choice DOES reach
 * argv, but only ever as one of the detected `model.options[].id` strings:
 * this catalog's constants, or a slug the installed CLI itself reported that
 * passed `isArgvSafeModelId` (model-compat.ts). The server validates the
 * requested id against that allowlist before it can be spliced in (see
 * `modelArgsFor`), so the `.cmd` shim's shell:true path stays
 * injection-safe. A free-text model box would break this and is deliberately
 * not offered.
 *
 * Three spliced values are not catalog constants, and each is CodeWiki's own
 * composition, validated in invoke.ts before it reaches argv: an MCP config
 * path and tool allowlist (ADR-0052), and a JSON answer schema (ADR-0070). An
 * inline schema is JSON, which cmd.exe would mangle, so it is only ever
 * passed to a CLI spawned without a shell.
 */

import type { StructuredOutputDialect } from "./structured-output";

/** One offerable `--model` value: the CLI token plus a UI label. */
export type AgentModelOption = {
  /** The exact token passed to the CLI (must be an allowlisted constant). */
  id: string;
  /** Human-readable label for the picker. */
  label: string;
  /** Effort levels supported by this concrete model. Omitted means none. */
  efforts?: readonly AgentEffortId[];
};

/** `none` turns reasoning off where a provider can (DeepSeek V4 thinking mode). */
export type AgentEffortId =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export type AgentEffortOption = {
  id: AgentEffortId;
  label: string;
  /** Complete fixed argv fragment for this provider and effort level. */
  args: readonly string[];
};

type AgentEffortConfig = {
  /** Index in invokeArgs where the fixed effort fragment is inserted. */
  spliceAt: number;
  options: readonly AgentEffortOption[];
};

/** How an agent exposes a `--model` selection, or absent if it takes none. */
export type AgentModelConfig = {
  /** Flag argv, e.g. `["--model"]`. */
  flag: readonly string[];
  /** Index in `invokeArgs` to splice `[...flag, id]` at (before the stdin
   *  positional, so codex's `exec -` stays well-formed). */
  spliceAt: number;
  /** The allowlist of choices the picker offers and the server validates. */
  options: readonly AgentModelOption[];
};

/** Optional CLI command that reports the models this installed runtime can
 * actually use. The primary probe may refresh provider/account availability;
 * fallbacks must remain local/offline-safe. */
export type AgentModelDiscovery = {
  format: "codex-debug-models";
  probes: readonly (readonly string[])[];
};

/**
 * How a CLI attaches a caller-supplied MCP toolset (ADR-0052). Flags are
 * catalog constants; the two spliced *values* — a server-authored config
 * path and a comma-joined allowlist of CodeWiki's own tool names — are
 * validated in invoke.ts before they reach argv. Absent when the CLI has no
 * stable restriction surface (codex today, per ADR-0043's deferral).
 */
type AgentMcpConfig = {
  /** Index in `invokeArgs` to splice the whole attachment fragment at. */
  spliceAt: number;
  /** e.g. `["--mcp-config"]`; the config path follows as its value. */
  configFlag: readonly string[];
  /** Fixed argv asserting only that config's servers exist, e.g.
   *  `["--strict-mcp-config"]`. */
  strictArgs: readonly string[];
  /** e.g. `["--allowedTools"]`; the comma-joined tool names follow. */
  allowedToolsFlag: readonly string[];
};

/**
 * How a CLI holds a JSON answer to a schema itself (ADR-0070). The flag is a
 * catalog constant; its one spliced value is a schema CodeWiki derives from
 * its own Zod schemas, never caller or Agent text, and invoke.ts validates it
 * before it reaches argv. Detection probes for the flag, so an older CLI
 * without it keeps the prompt contract alone.
 */
export type AgentStructuredOutputConfig = {
  /** Index in `invokeArgs` to splice `[...flag, value]` at. */
  spliceAt: number;
  /** e.g. `["--json-schema"]`; the schema or its file path follows. */
  flag: readonly string[];
  /**
   * What the value is: `inline`, the schema's JSON itself, which never goes
   * through a shell (an npm `.cmd` shim keeps the prompt contract); `file`,
   * the absolute path of a private file holding it.
   */
  carrier: "inline" | "file";
  /** The JSON Schema dialect the CLI's validator accepts (structured-output.ts). */
  dialect: StructuredOutputDialect;
  /** The flag exists when this argv's output mentions `marker`. */
  probe: { args: readonly string[]; marker: string };
};

export type AgentCatalogEntry = {
  id: string;
  name: string;
  /** Local subprocess or CodeWiki-owned provider adapter. */
  transport: "cli" | "api";
  binary?: string;
  versionArgs?: readonly string[];
  invokeArgs?: readonly string[];
  model?: AgentModelConfig;
  modelDiscovery?: AgentModelDiscovery;
  effort?: AgentEffortConfig;
  mcp?: AgentMcpConfig;
  structuredOutput?: AgentStructuredOutputConfig;
  api?: {
    /** The adapter that speaks this API, and the id its key is stored under. */
    provider: "deepseek";
    /** How credential messages name the provider. */
    providerName: string;
    baseUrl: string;
    credentialEnv: string;
    defaultModel: string;
  };
};

const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const EFFORT_LABELS: Partial<Record<AgentEffortId, string>> = {
  none: "Off (no thinking)",
  xhigh: "Extra high",
};

/** An effort option with its one label, carrying a provider's fixed argv. */
function effortOption(id: AgentEffortId, args: readonly string[]): AgentEffortOption {
  return { id, label: EFFORT_LABELS[id] ?? `${id[0].toUpperCase()}${id.slice(1)}`, args };
}
const LEGACY_CODEX_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export const AGENTS: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    transport: "cli",
    binary: "claude",
    versionArgs: ["--version"],
    // `claude -p` with no prompt argument reads the prompt from stdin.
    invokeArgs: ["-p"],
    // `claude --model <alias> -p`. The tier aliases resolve to each tier's
    // current default inside the CLI, so they stay correct as models roll
    // forward — no full model IDs to keep in sync here.
    model: {
      flag: ["--model"],
      spliceAt: 0,
      options: [
        { id: "fable", label: "Fable", efforts: STANDARD_EFFORTS },
        { id: "opus", label: "Opus", efforts: STANDARD_EFFORTS },
        { id: "sonnet", label: "Sonnet", efforts: STANDARD_EFFORTS },
        { id: "haiku", label: "Haiku" },
      ],
    },
    effort: {
      spliceAt: 0,
      options: STANDARD_EFFORTS.map((id) => effortOption(id, ["--effort", id])),
    },
    // ADR-0052: `claude` offers the stable restriction flags ADR-0043's last
    // rejection was waiting for. `--strict-mcp-config` keeps user-configured
    // MCP servers out of the run; `--allowedTools` is a hard allowlist, so an
    // attached toolset is enforced, not advisory.
    mcp: {
      spliceAt: 0,
      configFlag: ["--mcp-config"],
      strictArgs: ["--strict-mcp-config"],
      allowedToolsFlag: ["--allowedTools"],
    },
    // ADR-0070: `-p --json-schema <json>` takes the schema inline only (a
    // path is refused as invalid JSON), checks it with draft-07 Ajv, sends it
    // to the API as a draft 2020-12 tool input schema, and prints the bare
    // answer JSON in text mode, a fenced-block request in the prompt
    // notwithstanding.
    structuredOutput: {
      spliceAt: 0,
      flag: ["--json-schema"],
      carrier: "inline",
      dialect: "portable",
      probe: { args: ["--help"], marker: "--json-schema" },
    },
  },
  {
    id: "codex",
    name: "Codex",
    transport: "cli",
    binary: "codex",
    versionArgs: ["--version"],
    // `codex exec -` reads the prompt from stdin. Its dedicated model override
    // belongs between the `exec` subcommand and stdin positional.
    invokeArgs: ["exec", "-"],
    model: {
      flag: ["--model"],
      spliceAt: 1,
      // Labels and effort shapes for known Codex models. Detection replaces
      // this list with what `codex debug models` reports (model-compat.ts),
      // so a model the CLI adds appears without a catalog edit.
      options: [
        { id: "gpt-6-sol", label: "GPT-6 Sol", efforts: STANDARD_EFFORTS },
        { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: STANDARD_EFFORTS },
        { id: "gpt-6-astra", label: "GPT-6 Astra", efforts: STANDARD_EFFORTS },
        { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", efforts: STANDARD_EFFORTS },
        { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", efforts: STANDARD_EFFORTS },
        { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", efforts: STANDARD_EFFORTS },
        { id: "gpt-5.6", label: "GPT-5.6", efforts: STANDARD_EFFORTS },
        { id: "gpt-5.4", label: "GPT-5.4", efforts: LEGACY_CODEX_EFFORTS },
        {
          id: "gpt-5.3-codex-spark",
          label: "GPT-5.3 Codex Spark",
          efforts: LEGACY_CODEX_EFFORTS,
        },
      ],
    },
    modelDiscovery: {
      format: "codex-debug-models",
      probes: [
        ["debug", "models"],
        ["debug", "models", "--bundled"],
      ],
    },
    effort: {
      spliceAt: 1,
      options: [...STANDARD_EFFORTS, "ultra" as const].map((id) =>
        effortOption(id, ["--config", `model_reasoning_effort="${id}"`]),
      ),
    },
    // ADR-0070: `exec --output-schema <file>` sends the file verbatim as a
    // strict Responses `json_schema` format, and stdout carries only the final
    // message.
    structuredOutput: {
      spliceAt: 1,
      flag: ["--output-schema"],
      carrier: "file",
      dialect: "openai-strict",
      probe: { args: ["exec", "--help"], marker: "--output-schema" },
    },
  },
  {
    id: "deepseek",
    name: "DeepSeek API",
    transport: "api",
    api: {
      provider: "deepseek",
      providerName: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      credentialEnv: "DEEPSEEK_API_KEY",
      // Start with the economical Flash model. Pro remains intentionally
      // absent until workload quality/cost evidence justifies a second choice.
      defaultModel: "deepseek-v4-flash",
    },
    model: {
      // API adapters validate the same fixed model allowlist but do not splice
      // argv. These values are inert and retained so the picker can share the
      // existing model metadata shape.
      flag: [],
      spliceAt: 0,
      options: [
        {
          id: "deepseek-v4-flash",
          label: "DeepSeek-V4-Flash",
          // V4-Flash's thinking mode can be turned off (`none`, sent as
          // `thinking: {type: "disabled"}`); it then answers directly. With
          // thinking on, DeepSeek's thinking-mode guide (read 2026-10-07)
          // accepts `reasoning_effort` low, high and max, folding medium and
          // xhigh into high. `low` is a real level no study here has
          // measured, so it is not offered yet.
          efforts: ["none", "high", "max"],
        },
      ],
    },
    effort: {
      spliceAt: 0,
      options: (["none", "high", "max"] as const).map((id) => effortOption(id, [])),
    },
  },
] as const;

/**
 * The model a selection runs — the one "no model chosen" rule, which Agent
 * resolution binds and the selection badge describes. A chosen model runs
 * as-is; with none, an API Agent runs its catalog default (CodeWiki always
 * names the model on the wire), while a CLI runs its own configured default,
 * which CodeWiki cannot see (`model` undefined).
 */
export function effectiveModel(
  entry: Pick<AgentCatalogEntry, "transport" | "api">,
  model: string | null | undefined,
):
  | { model: string; source: "selected" | "catalog-default" }
  | { model: undefined; source: "cli-default" } {
  if (model) return { model, source: "selected" };
  if (entry.transport === "api" && entry.api) {
    return { model: entry.api.defaultModel, source: "catalog-default" };
  }
  return { model: undefined, source: "cli-default" };
}

/** What to tell a person whose API Agent has no credential. */
export function missingCredentialMessage(
  entry: Pick<AgentCatalogEntry, "name"> & { api: Pick<NonNullable<AgentCatalogEntry["api"]>, "credentialEnv"> },
): string {
  return `Configure ${entry.name} in Model Setup or set ${entry.api.credentialEnv}`;
}

/**
 * Whether the catalog allows `model`, and `effort` on that model, for `entry`,
 * whatever its transport. The one allowlist check: argv building
 * ({@link modelArgsFor}, {@link effortArgsFor}), Agent resolution and the
 * saved-preference resolvers all ask it. No model is the Agent's own default
 * and always allowed; an effort needs a pinned model, because efforts are per
 * model.
 */
type SelectionCheck =
  | { ok: true }
  | { ok: false; reason: "unknown-model" | "unknown-effort"; message: string };

export function validateSelection(
  entry: Pick<AgentCatalogEntry, "id" | "model">,
  model: string | undefined,
  effort: string | undefined,
): SelectionCheck {
  if (!model) {
    return effort
      ? {
          ok: false,
          reason: "unknown-effort",
          message: `Effort "${effort}" requires a pinned model for agent "${entry.id}"`,
        }
      : { ok: true };
  }
  if (!entry.model) {
    return {
      ok: false,
      reason: "unknown-model",
      message: `Agent "${entry.id}" does not accept a model selection`,
    };
  }
  const choice = entry.model.options.find((option) => option.id === model);
  if (!choice) {
    return {
      ok: false,
      reason: "unknown-model",
      message: `Unknown model "${model}" for agent "${entry.id}"`,
    };
  }
  if (effort && !choice.efforts?.includes(effort as AgentEffortId)) {
    return {
      ok: false,
      reason: "unknown-effort",
      message: `Effort "${effort}" is not supported by model "${model}"`,
    };
  }
  return { ok: true };
}

/**
 * Resolve a requested model id into the argv fragment to splice into
 * `invokeArgs`, enforcing the allowlist. Returns the empty tail when no model
 * was requested (or the agent takes none); rejects an id that isn't one of the
 * agent's `model.options` — the guard that keeps only catalog constants on the
 * command line. `spliceAt` is returned alongside so callers splice at the
 * agent's chosen site.
 */
type ModelArgsResult =
  | { ok: true; args: readonly string[]; spliceAt: number }
  | { ok: false; message: string };

export function modelArgsFor(
  entry: Pick<AgentCatalogEntry, "id" | "model" | "transport">,
  model: string | undefined,
): ModelArgsResult {
  if (!model) return { ok: true, args: [], spliceAt: 0 };
  if (entry.transport !== "cli") {
    return {
      ok: false,
      message: `Agent "${entry.id}" is not a CLI and has no model argv`,
    };
  }
  const check = validateSelection(entry, model, undefined);
  if (!check.ok) return check;
  return {
    ok: true,
    args: [...entry.model!.flag, model],
    spliceAt: entry.model!.spliceAt,
  };
}

type EffortArgsResult =
  | { ok: true; args: readonly string[]; spliceAt: number }
  | { ok: false; message: string };

/** Resolve a model-specific effort choice into a fixed provider argv fragment. */
export function effortArgsFor(
  entry: Pick<AgentCatalogEntry, "id" | "model" | "effort" | "transport">,
  model: string | undefined,
  effort: string | undefined,
): EffortArgsResult {
  if (!effort) return { ok: true, args: [], spliceAt: 0 };
  if (entry.transport !== "cli") {
    return {
      ok: false,
      message: `Agent "${entry.id}" is not a CLI and has no effort argv`,
    };
  }
  const check = validateSelection(entry, model, effort);
  if (!check.ok) return check;
  const selectedEffort = entry.effort?.options.find((option) => option.id === effort);
  if (!selectedEffort || !entry.effort) {
    return {
      ok: false,
      message: `Agent "${entry.id}" does not accept an effort selection`,
    };
  }
  return {
    ok: true,
    args: selectedEffort.args,
    spliceAt: entry.effort.spliceAt,
  };
}
