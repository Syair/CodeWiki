import { statSync, constants, accessSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { AGENTS, type Agent } from "./catalog";

export type AgentStatus = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path: string | null;
  version: string | null;
  buildArgs: (prompt: string) => string[];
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
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  // Empty first entry allows matching binaries that already include their
  // extension (common when PATH is munged with explicit `binary.exe` entries).
  return ["", ...raw.split(";").filter(Boolean)];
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
 * Probe the version string. A failed probe does NOT disqualify the agent —
 * we still report available:true as long as the binary exists. Returns null
 * on timeout, non-zero exit, or any spawn error.
 */
function probeVersion(
  binaryPath: string,
  versionArgs: readonly string[],
): string | null {
  try {
    const result = spawnSync(binaryPath, [...versionArgs], {
      timeout: VERSION_PROBE_TIMEOUT_MS,
      // shell: false (the default) — versionArgs are passed as discrete argv
      // elements so a malformed PATH entry can't inject shell behavior.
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
  return AGENTS.map((agent: Agent): AgentStatus => {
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
      buildArgs: agent.buildArgs,
    };
  });
}
