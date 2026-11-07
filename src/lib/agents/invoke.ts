import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { processGlobal } from "@/lib/util/process-global";
import type { AgentStatus } from "./detect";
import { spawnNeedsShell, spawnSpecFor } from "./detect";
import { effortArgsFor, modelArgsFor } from "./catalog";

export type InvokeOptions = {
  /** The repository root the spawned process runs in (see AgentInvokeOptions.cwd). */
  cwd: string;
  /**
   * Optional `--model` selection. Must be one of the agent's
   * `model.options[].id` — anything else throws before spawn, so only
   * catalog-constant model tokens ever reach argv (see catalog.ts).
   */
  model?: string;
  /** Optional model-specific reasoning effort, validated against the catalog. */
  effort?: string;
  /**
   * Optional MCP toolset attachment (ADR-0052). Only honoured when the
   * agent's catalog entry carries an `mcp` config; the flags are catalog
   * constants and the two values are validated below before touching argv.
   */
  mcp?: { configPath: string; allowedTools: readonly string[] };
  /**
   * The value for the agent's structured-output flag (ADR-0070): the schema's
   * JSON for an `inline` carrier, the schema file's absolute path for a
   * `file` one. Only honoured when the agent's status carries a probed
   * `structuredOutput` config; validated below before touching argv.
   */
  structuredOutput?: string;
};

/**
 * Whether a schema file path passes through cmd.exe unchanged (an npm `.cmd`
 * shim): cmd.exe splits on spaces and interprets `&|<>^%"()`, so only a path
 * made of these characters is safe there.
 */
export function shellSafePath(path: string): boolean {
  return /^[A-Za-z0-9_.~:\\/-]+$/.test(path);
}

/**
 * Tool names CodeWiki itself composes (`mcp__codewiki__search_wiki`). The
 * check is defense-in-depth for the argv discipline: these values never come
 * from a user or an agent, but argv additions are validated at the spawn
 * boundary regardless (see catalog.ts).
 */
const MCP_TOOL_NAME = /^[A-Za-z0-9_]+$/;

/**
 * Build the fixed invocation argv, splicing in a validated `--model` fragment
 * when one is requested. The base tail comes verbatim from the catalog; the
 * model token is allowlist-checked by `modelArgsFor`, so the result is still
 * entirely composed of catalog constants.
 */
function buildInvokeArgs(
  agent: AgentStatus,
  model?: string,
  effort?: string,
  mcp?: InvokeOptions["mcp"],
  structuredOutput?: string,
): string[] {
  const resolvedModel = modelArgsFor(agent, model);
  if (!resolvedModel.ok) throw new Error(resolvedModel.message);
  const resolvedEffort = effortArgsFor(agent, model, effort);
  if (!resolvedEffort.ok) throw new Error(resolvedEffort.message);
  const args = [...agent.invokeArgs];
  if (resolvedModel.args.length > 0) {
    args.splice(resolvedModel.spliceAt, 0, ...resolvedModel.args);
  }
  if (resolvedEffort.args.length > 0) {
    args.splice(resolvedEffort.spliceAt, 0, ...resolvedEffort.args);
  }
  // MCP attachment (ADR-0052). claude splices every fragment at index 0,
  // where relative flag order is inert; a future entry with positional
  // sensitivity must choose its `mcp.spliceAt` accordingly.
  if (mcp && agent.mcp) {
    if (!isAbsolute(mcp.configPath)) {
      throw new Error(`MCP config path must be absolute: "${mcp.configPath}"`);
    }
    if (mcp.allowedTools.length === 0) {
      throw new Error("MCP attachment requires a non-empty tool allowlist");
    }
    for (const name of mcp.allowedTools) {
      if (!MCP_TOOL_NAME.test(name)) {
        throw new Error(`Invalid MCP tool name for argv: "${name}"`);
      }
    }
    args.splice(
      agent.mcp.spliceAt,
      0,
      ...agent.mcp.configFlag,
      mcp.configPath,
      ...agent.mcp.strictArgs,
      ...agent.mcp.allowedToolsFlag,
      mcp.allowedTools.join(","),
    );
  }
  if (structuredOutput !== undefined) {
    const config = agent.structuredOutput;
    if (!config) {
      throw new Error(`Agent "${agent.id}" has no structured-output flag`);
    }
    const throughShell = agent.path !== null && spawnNeedsShell(agent.path);
    if (config.carrier === "inline") {
      // Defense in depth: the value is a schema CodeWiki serialized, and
      // JSON is exactly what cmd.exe would split and reinterpret.
      if (throughShell) {
        throw new Error("An inline answer schema cannot pass through a shell");
      }
      if (!isJsonObject(structuredOutput)) {
        throw new Error("The answer schema must be a JSON object");
      }
    } else {
      if (!isAbsolute(structuredOutput)) {
        throw new Error(`Answer schema path must be absolute: "${structuredOutput}"`);
      }
      if (throughShell && !shellSafePath(structuredOutput)) {
        throw new Error(`Answer schema path cannot pass through a shell: "${structuredOutput}"`);
      }
    }
    args.splice(config.spliceAt, 0, ...config.flag, structuredOutput);
  }
  return args;
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Process handle with piped stdio. stdin is already written and closed. */
type AgentProcess = ChildProcessByStdio<Writable, Readable, Readable>;

/* ------------------------------------------------------------------------ */
/* Process-exit cleanup                                                      */
/* ------------------------------------------------------------------------ */

/**
 * Every agent CLI this process has spawned and not yet reaped.
 *
 * An agent invocation outlives the request that started it (planning runs are
 * background work, ADR-0011), and killing the server is the ordinary way to
 * stop one. A spawned `claude`/`codex` is not in the server's process group on
 * Windows and is not killed with it, so without this the children survive as
 * orphans — still burning provider quota, still holding the repository open,
 * and still able to write a Page for a run that no longer exists. The
 * per-invocation AbortSignal only covers cancellation *inside* a live process.
 *
 * Process-global: a dev hot reload re-evaluates this module while the
 * previous instance's children are still running, and a module-local set would
 * lose them; the exit hook is likewise installed once per process, not once
 * per copy of the module.
 */
const processState = processGlobal("agents.children", () => ({
  children: new Set<ChildProcess>(),
  exitHookInstalled: false,
}));
const liveChildren = processState.children;

/**
 * SIGTERM every tracked child and forget it — the body of the exit hook below,
 * exported so the teardown contract is testable without emitting process
 * signals from a test runner.
 */
export function killTrackedAgentChildren(): void {
  for (const child of [...liveChildren]) {
    liveChildren.delete(child);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone; there is nothing to report at exit time anyway.
    }
  }
}

/**
 * Register the exit hooks once per process. `exit` handlers must be
 * synchronous, which `kill` is.
 *
 * A listener on `SIGINT`/`SIGTERM` suppresses Node's default termination, so
 * this one restores it when nothing else is handling the signal — otherwise
 * Ctrl-C in `pnpm dev` would stop killing the server.
 */
function installExitHook(): void {
  if (processState.exitHookInstalled) return;
  processState.exitHookInstalled = true;
  process.on("exit", killTrackedAgentChildren);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      killTrackedAgentChildren();
      if (process.listenerCount(signal) <= 1) {
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
      }
    });
  }
}

/**
 * Track a spawned agent child until it exits, so process teardown can SIGTERM
 * it. Exported for the API-transport agents' own subprocesses, if they ever
 * grow any; CLI invocations register themselves below.
 */
export function trackAgentChild(child: ChildProcess): void {
  installExitHook();
  liveChildren.add(child);
  const forget = () => liveChildren.delete(child);
  child.once("close", forget);
  child.once("error", forget);
}

/**
 * Spawn the agent's CLI in non-interactive mode and deliver the prompt over
 * stdin. The caller is responsible for wiring stdout / stderr / exit / error
 * listeners on the returned ChildProcess.
 *
 * The prompt never touches argv or a shell. Direct binaries (.exe) spawn
 * with shell:false; npm .cmd shims must go through cmd.exe (Node's
 * CVE-2024-27980 guard), which is safe only because the argv tail is a
 * fixed allowlisted array from the catalog — see spawnSpecFor.
 */
export function invokeAgent(
  agent: AgentStatus,
  prompt: string,
  options: InvokeOptions,
): AgentProcess {
  if (agent.transport !== "cli") {
    throw new Error(`Agent "${agent.id}" is not a CLI process`);
  }
  if (!agent.available || !agent.path) {
    throw new Error(
      `Agent "${agent.id}" is not available — binary "${agent.binary}" was not found on PATH.`,
    );
  }
  const spec = spawnSpecFor(
    agent.path,
    buildInvokeArgs(agent, options.model, options.effort, options.mcp, options.structuredOutput),
  );
  const child = spawn(spec.file, spec.args, {
    cwd: options.cwd,
    shell: spec.shell,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // If the child dies before consuming stdin (bad install, instant crash),
  // the pending write surfaces as EPIPE — swallow it; the caller already
  // observes the failure through the exit code.
  child.stdin.on("error", () => {});
  child.stdin.write(prompt, "utf8");
  child.stdin.end();
  trackAgentChild(child);
  return child;
}
