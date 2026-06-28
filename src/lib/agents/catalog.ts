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
 *
 * The prompt always travels over stdin, never argv. Two Windows realities
 * force this: npm-installed CLIs resolve to `.cmd` shims that Node will only
 * spawn through cmd.exe (CVE-2024-27980 guard), where argv escaping of
 * arbitrary text is unsafe — and the whole command line is capped at ~32K
 * characters, which real prompts (survey context, existing-page lists)
 * can exceed. stdin has neither problem, and because invokeArgs is a fixed
 * allowlisted array, nothing user- or agent-controlled ever reaches a shell.
 */

export type AgentCatalogEntry = {
  id: string;
  name: string;
  binary: string;
  versionArgs: readonly string[];
  invokeArgs: readonly string[];
};

export const AGENTS: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    // `claude -p` with no prompt argument reads the prompt from stdin.
    invokeArgs: ["-p"],
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    versionArgs: ["--version"],
    // `codex exec -` reads the prompt from stdin.
    invokeArgs: ["exec", "-"],
  },
] as const;
