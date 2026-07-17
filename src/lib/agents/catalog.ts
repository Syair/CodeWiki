/**
 * Catalog of local coding-agent CLIs the app knows how to drive. Adding a new
 * agent is a single object literal here — no other code changes required.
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
 * argv, but only ever as one of the fixed `model.options[].id` strings from
 * this catalog — the server validates the requested id against the allowlist
 * before it can be spliced in (see `modelArgsFor`). So "every argv element we
 * ever pass is a fixed string from the catalog" still holds, and the `.cmd`
 * shim's shell:true path stays injection-safe. A free-text model box would
 * break this and is deliberately not offered.
 */

/** One offerable `--model` value: the CLI token plus a UI label. */
export type AgentModelOption = {
  /** The exact token passed to the CLI (must be an allowlisted constant). */
  id: string;
  /** Human-readable label for the picker. */
  label: string;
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

export type AgentCatalogEntry = {
  id: string;
  name: string;
  binary: string;
  versionArgs: readonly string[];
  invokeArgs: readonly string[];
  model?: AgentModelConfig;
};

export const AGENTS: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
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
        { id: "opus", label: "Opus" },
        { id: "sonnet", label: "Sonnet" },
        { id: "haiku", label: "Haiku" },
      ],
    },
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    versionArgs: ["--version"],
    // `codex exec -` reads the prompt from stdin. Its dedicated model override
    // belongs between the `exec` subcommand and stdin positional.
    invokeArgs: ["exec", "-"],
    model: {
      flag: ["--model"],
      spliceAt: 1,
      // Current documented Codex choices. Entitlement checks remain the CLI's
      // responsibility; this allowlist keeps shell argv catalog-controlled.
      options: [
        { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
        { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
        { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
        { id: "gpt-5.6", label: "GPT-5.6" },
        { id: "gpt-5.4", label: "GPT-5.4" },
        { id: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
      ],
    },
  },
] as const;

/**
 * Resolve a requested model id into the argv fragment to splice into
 * `invokeArgs`, enforcing the allowlist. Returns the empty tail when no model
 * was requested (or the agent takes none); rejects an id that isn't one of the
 * agent's `model.options` — the guard that keeps only catalog constants on the
 * command line. `spliceAt` is returned alongside so callers splice at the
 * agent's chosen site.
 */
export type ModelArgsResult =
  | { ok: true; args: readonly string[]; spliceAt: number }
  | { ok: false; message: string };

export function modelArgsFor(
  entry: Pick<AgentCatalogEntry, "id" | "model">,
  model: string | undefined,
): ModelArgsResult {
  if (!model) return { ok: true, args: [], spliceAt: 0 };
  if (!entry.model) {
    return { ok: false, message: `Agent "${entry.id}" does not accept a model selection` };
  }
  const choice = entry.model.options.find((o) => o.id === model);
  if (!choice) {
    return {
      ok: false,
      message: `Unknown model "${model}" for agent "${entry.id}"`,
    };
  }
  return {
    ok: true,
    args: [...entry.model.flag, choice.id],
    spliceAt: entry.model.spliceAt,
  };
}
