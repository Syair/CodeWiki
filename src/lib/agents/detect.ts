import { statSync, constants, accessSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  AGENTS,
  type AgentCatalogEntry,
  type AgentEffortConfig,
  type AgentModelConfig,
} from "./catalog";

export type AgentStatus = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path: string | null;
  version: string | null;
  invokeArgs: readonly string[];
  /** The agent's `--model` selector, if it offers one (catalog-carried). */
  model?: AgentModelConfig;
  /** Provider-specific effort argv fragments (catalog-carried). */
  effort?: AgentEffortConfig;
};

const VERSION_PROBE_TIMEOUT_MS = 3000;

function isWindows(): boolean {
  return process.platform === "win32";
}

function getPathDirs(): string[] {
  const raw = process.env.PATH ?? "";
  return raw.split(delimiter).filter(Boolean);
}

function getPathExtensions(): string[] {
  if (!isWindows()) return [""];
  // PATHEXT extensions only — deliberately NOT the bare name. npm installs
  // an extensionless POSIX sh shim next to its .cmd/.ps1 shims; Windows
  // cannot execute it, but it used to win detection and then fail every
  // spawn (the "version unknown" Codex bug).
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  return raw.split(";").filter(Boolean);
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
  } catch {
    return false;
  }
  if (isWindows()) return true; // Windows leans on file extensions, not bits
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First absolute path on PATH that resolves to an executable file, or null. */
function findOnPath(binary: string): string | null {
  const dirs = getPathDirs();
  const exts = getPathExtensions();
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, binary + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Node refuses to spawn .cmd/.bat without a shell (CVE-2024-27980). These
 * are npm's shims, so they're unavoidable on Windows. Routing them through
 * cmd.exe is safe here because every argv element we ever pass is a fixed
 * string from the catalog ("--version", "exec", "-", "-p") — prompts travel
 * over stdin, never through the shell.
 */
export function spawnSpecFor(
  binaryPath: string,
  args: readonly string[],
): { file: string; args: string[]; shell: boolean } {
  const needsShell = isWindows() && /\.(cmd|bat)$/i.test(binaryPath);
  return {
    // With shell:true Node concatenates file+args verbatim; quote the path
    // so directories with spaces survive cmd.exe parsing.
    file: needsShell ? `"${binaryPath}"` : binaryPath,
    args: [...args],
    shell: needsShell,
  };
}

/**
 * Probe the version string. A failed probe does NOT disqualify the agent —
 * we still report available:true as long as the binary exists. Returns null
 * on timeout, non-zero exit, or any spawn error.
 */
function probeVersion(
  binaryPath: string,
  versionArgs: readonly string[],
): string | null {
  try {
    const spec = spawnSpecFor(binaryPath, versionArgs);
    const result = spawnSync(spec.file, spec.args, {
      timeout: VERSION_PROBE_TIMEOUT_MS,
      shell: spec.shell,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error) return null;
    if (result.status !== 0) return null;
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (!out) return null;
    // Take the first non-empty line — most CLIs print `name version` or just
    // the version on a single line.
    const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0);
    return firstLine ? firstLine.trim() : null;
  } catch {
    return null;
  }
}

export function detect(): AgentStatus[] {
  return AGENTS.map((agent: AgentCatalogEntry): AgentStatus => {
    const path = findOnPath(agent.binary);
    const available = path !== null;
    const version = available ? probeVersion(path!, agent.versionArgs) : null;
    return {
      id: agent.id,
      name: agent.name,
      binary: agent.binary,
      available,
      path,
      version,
      invokeArgs: agent.invokeArgs,
      model: agent.model,
      effort: agent.effort,
    };
  });
}
