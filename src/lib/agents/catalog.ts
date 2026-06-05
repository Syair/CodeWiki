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
 *   - buildArgs   given a prompt string, returns the full argv tail for a
 *                 non-interactive one-shot invocation
 *
 * `buildArgs` is a function so the caller never has to concatenate prompts
 * into shell strings — the prompt is always a discrete argv element, which
 * means quotes and special characters in the prompt do not need escaping.
 */

export type Agent = {
  id: string;
  name: string;
  binary: string;
  versionArgs: readonly string[];
  buildArgs: (prompt: string) => string[];
};

export const AGENTS: readonly Agent[] = [
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    versionArgs: ["--version"],
    buildArgs: (prompt) => ["exec", prompt],
  },
] as const;
