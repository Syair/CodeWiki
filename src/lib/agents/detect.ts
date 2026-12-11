/**
 * Agent discovery: CLI Agents are detected on PATH; API Agents are enabled by
 * server-side environment or machine-local credentials.
 *
 * Importing this module performs no scan and mutates no environment — nothing
 * here runs until a caller asks for it. The invariant lives on this file
 * because this is the module that would do the scanning.
 */

import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { spawn } from "node:child_process";
import {
  AGENTS,
  type AgentCatalogEntry,
  type AgentModelDiscovery,
  type AgentStructuredOutputConfig,
} from "./catalog";
import {
  filterModelConfigForRuntime,
  type ModelCompatibilitySource,
} from "./model-compat";
import { getProviderCredential } from "@/lib/credentials/store";
import { testModelEndpoint } from "./test-endpoint";

/**
 * A catalog entry as detection found it on this machine. The catalog-carried
 * fields are the entry's own (`model` is narrowed to what the runtime accepts,
 * never widened); detection adds only what it probed.
 */
export type AgentStatus = Pick<
  AgentCatalogEntry,
  "id" | "name" | "transport" | "model" | "effort" | "mcp" | "structuredOutput"
> & {
  binary: string | null;
  available: boolean;
  path: string | null;
  version: string | null;
  invokeArgs: readonly string[];
  api?: NonNullable<AgentCatalogEntry["api"]> & {
    credentialSource: "environment" | "stored" | null;
  };
  /** Whether pinned choices came from the live CLI or CodeWiki had to fall
   * back to omitting --model. */
  modelCompatibility?: {
    source: ModelCompatibilitySource;
    warning?: string;
  };
};

/**
 * What `/api/agents` reports: an {@link AgentStatus} without its execution
 * argv. API credentials never enter `AgentStatus`, so a client sees only the
 * environment variable's name.
 */
export type DetectedAgent = Omit<AgentStatus, "invokeArgs">;

const VERSION_PROBE_TIMEOUT_MS = 3000;
/** A runaway probe can't grow unbounded. */
const PROBE_MAX_OUTPUT = 4 * 1024 * 1024;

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
  // cannot execute it, yet it would win detection and then fail every
  // spawn (the "version unknown" Codex bug).
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  return raw.split(";").filter(Boolean);
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const st = await stat(candidate);
    if (!st.isFile()) return false;
  } catch {
    return false;
  }
  if (isWindows()) return true; // Windows leans on file extensions, not bits
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * First absolute path on PATH that resolves to an executable file, or null.
 * Candidates are tested concurrently and the winner picked by PATH order, so
 * precedence is exactly what a serial scan would have found.
 */
async function findOnPath(binary: string): Promise<string | null> {
  const candidates = getPathDirs().flatMap((dir) =>
    getPathExtensions().map((ext) => join(dir, binary + ext)),
  );
  const hits = await Promise.all(candidates.map(isExecutableFile));
  const first = hits.indexOf(true);
  return first === -1 ? null : candidates[first];
}

/**
 * Whether spawning `binaryPath` must go through cmd.exe, which concatenates
 * argv verbatim: Node refuses to spawn .cmd/.bat without a shell
 * (CVE-2024-27980), and npm's Windows shims are exactly those. A caller that
 * would pass a value cmd.exe can mangle (an inline JSON schema)
 * asks this first.
 */
export function spawnNeedsShell(binaryPath: string): boolean {
  return isWindows() && /\.(cmd|bat)$/i.test(binaryPath);
}

/**
 * Node refuses to spawn .cmd/.bat without a shell (CVE-2024-27980). These
 * are npm's shims, so they're unavoidable on Windows. Routing them through
 * cmd.exe is safe here because every argv element we ever pass is a fixed
 * string from the catalog ("--version", "exec", "-", "-p") or a value
 * invoke.ts validated for this path — prompts travel over stdin, never
 * through the shell.
 */
export function spawnSpecFor(
  binaryPath: string,
  args: readonly string[],
): { file: string; args: string[]; shell: boolean } {
  const needsShell = spawnNeedsShell(binaryPath);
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
 *
 * Asynchronous on purpose (COD-perf): under `spawnSync` a cold detection or
 * an explicit rescan stalls the event loop for the whole probe — several
 * seconds of Node-CLI startup through a cmd.exe shim, during which no other
 * request, poll, or render is served. `stdio` still ignores stdin
 * so a CLI that reads it can't hang until the timeout.
 */
function probeText(
  binaryPath: string,
  args: readonly string[],
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const spec = spawnSpecFor(binaryPath, args);
      const child = spawn(spec.file, spec.args, {
        timeout: VERSION_PROBE_TIMEOUT_MS,
        shell: spec.shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      const collect = (chunk: Buffer) => {
        if (out.length >= PROBE_MAX_OUTPUT) return;
        out = (out + chunk.toString("utf8")).slice(0, PROBE_MAX_OUTPUT);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", () => done(null));
      // A timeout kills the child, which closes with a null code — the same
      // "no usable answer" as a non-zero exit.
      child.on("close", (code) => {
        if (code !== 0) return done(null);
        const trimmed = out.trim();
        // Keep the full output: version callers take the first line, while
        // model discovery consumes the complete JSON document.
        done(trimmed.length > 0 ? trimmed : null);
      });
    } catch {
      done(null);
    }
  });
}

async function probeVersion(
  binaryPath: string,
  versionArgs: readonly string[],
): Promise<string | null> {
  const output = await probeText(binaryPath, versionArgs);
  if (!output) return null;
  const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? firstLine.trim() : null;
}

async function probeModelCatalog(
  binaryPath: string,
  discovery: AgentModelDiscovery | undefined,
): Promise<string | null> {
  if (!discovery) return null;
  // Sequential by design: each probe is the previous one's fallback.
  for (const args of discovery.probes) {
    const output = await probeText(binaryPath, args);
    if (output) return output;
  }
  return null;
}

/** Probes the selected catalog entries concurrently — they share no state, and the
 *  wall time of a cold detect is now the slowest single CLI, not their sum. */
export function detect(transport?: AgentCatalogEntry["transport"]): Promise<AgentStatus[]> {
  return Promise.all(
    AGENTS.filter((agent) => !transport || agent.transport === transport).map(async (agent): Promise<AgentStatus> => {
    if (agent.transport === "api") {
      const api = agent.api!;
      // Detection is request-facing and must not synchronously read the
      // machine-local secret file. While the e2e profile's stub stands in for
      // the credential, none is read and the Agent is available.
      const credential = await testModelEndpoint(api.provider)
        ? { source: "stored" as const }
        : await getProviderCredential(api.provider);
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

    const path = await findOnPath(agent.binary!);
    const available = path !== null;
    // Independent probes of the same binary; overlap them.
    const [version, runtimeCatalog, structuredOutput] = await Promise.all([
      available ? probeVersion(path!, agent.versionArgs!) : null,
      available && agent.modelDiscovery
        ? probeModelCatalog(path!, agent.modelDiscovery)
        : null,
      available && agent.structuredOutput
        ? probeStructuredOutput(path!, agent.structuredOutput)
        : null,
    ]);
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
      ...(agent.mcp ? { mcp: agent.mcp } : {}),
      ...(structuredOutput ? { structuredOutput } : {}),
    };
    }),
  );
}

/**
 * The catalog's structured-output config when this installed CLI has the
 * flag, else null. A failed or timed-out probe reads as "no flag":
 * the CLI keeps the prompt contract, which every JSON pass still states, so a
 * wrong "no" costs only the native check, never a run.
 */
async function probeStructuredOutput(
  binaryPath: string,
  config: AgentStructuredOutputConfig,
): Promise<AgentStructuredOutputConfig | null> {
  const help = await probeText(binaryPath, config.probe.args);
  return helpMentionsFlag(help, config.probe.marker) ? config : null;
}

/**
 * Whether help output lists `marker` as a flag of its own: followed by a space,
 * `=`, `,` or the line's end, so `--json-schema-file` would not count as
 * `--json-schema`.
 */
export function helpMentionsFlag(help: string | null, marker: string): boolean {
  if (!help) return false;
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${escaped}(?=[\\s=,]|$)`, "m").test(help);
}
