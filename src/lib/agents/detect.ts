import { statSync, constants, accessSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  AGENTS,
  type AgentCatalogEntry,
  type AgentEffortConfig,
  type AgentModelConfig,
  type AgentModelDiscovery,
} from "./catalog";
import {
  filterModelConfigForRuntime,
  type ModelCompatibilitySource,
} from "./model-compat";
import { getDeepSeekCredential } from "./credentials";

export type AgentStatus = {
  id: string;
  name: string;
  transport: "cli" | "api";
  binary: string | null;
  available: boolean;
  path: string | null;
  version: string | null;
  invokeArgs: readonly string[];
  api?: {
    provider: "deepseek";
    baseUrl: string;
    credentialEnv: string;
    defaultModel: string;
    credentialSource: "environment" | "stored" | null;
  };
  /** The agent's `--model` selector, if it offers one (catalog-carried). */
  model?: AgentModelConfig;
  /** Whether pinned choices came from the live CLI or CodeWiki had to fall
   * back to omitting --model. */
  modelCompatibility?: {
    source: ModelCompatibilitySource;
    warning?: string;
  };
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
function probeText(
  binaryPath: string,
  args: readonly string[],
): string | null {
  try {
    const spec = spawnSpecFor(binaryPath, args);
    const result = spawnSync(spec.file, spec.args, {
      timeout: VERSION_PROBE_TIMEOUT_MS,
      shell: spec.shell,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error) return null;
    if (result.status !== 0) return null;
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (!out) return null;
    // Keep the full output: version callers take the first line, while model
    // discovery consumes the complete JSON document.
    return out;
  } catch {
    return null;
  }
}

function probeVersion(
  binaryPath: string,
  versionArgs: readonly string[],
): string | null {
  const output = probeText(binaryPath, versionArgs);
  if (!output) return null;
  const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? firstLine.trim() : null;
}

function probeModelCatalog(
  binaryPath: string,
  discovery: AgentModelDiscovery | undefined,
): string | null {
  if (!discovery) return null;
  for (const args of discovery.probes) {
    const output = probeText(binaryPath, args);
    if (output) return output;
  }
  return null;
}

export function detect(): AgentStatus[] {
  return AGENTS.map((agent: AgentCatalogEntry): AgentStatus => {
    if (agent.transport === "api") {
      const api = agent.api!;
      const credential = getDeepSeekCredential();
      return {
        id: agent.id,
        name: agent.name,
        transport: "api",
        binary: null,
        available: credential !== null,
        path: null,
        version: null,
        invokeArgs: [],
        api: { ...api, credentialSource: credential?.source ?? null },
        model: agent.model,
        modelCompatibility: { source: "static" },
        effort: agent.effort,
      };
    }

    const path = findOnPath(agent.binary!);
    const available = path !== null;
    const version = available ? probeVersion(path!, agent.versionArgs!) : null;
    const runtimeCatalog =
      available && agent.modelDiscovery
        ? probeModelCatalog(path!, agent.modelDiscovery)
        : null;
    const compatibility = filterModelConfigForRuntime(agent, runtimeCatalog);
    return {
      id: agent.id,
      name: agent.name,
      transport: "cli",
      binary: agent.binary!,
      available,
      path,
      version,
      invokeArgs: agent.invokeArgs!,
      model: compatibility.model,
      modelCompatibility: {
        source: compatibility.source,
        ...(compatibility.warning ? { warning: compatibility.warning } : {}),
      },
      effort: agent.effort,
    };
  });
}
