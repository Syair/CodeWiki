import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { AgentStatus } from "./detect";
import { spawnSpecFor } from "./detect";
import { effortArgsFor, modelArgsFor } from "./catalog";

export type InvokeOptions = {
  /** Working directory for the spawned process. Defaults to process.cwd(). */
  cwd?: string;
  /**
   * Optional `--model` selection. Must be one of the agent's
   * `model.options[].id` — anything else throws before spawn, so only
   * catalog-constant model tokens ever reach argv (see catalog.ts).
   */
  model?: string;
  /** Optional model-specific reasoning effort, validated against the catalog. */
  effort?: string;
};

/**
 * Build the fixed invocation argv, splicing in a validated `--model` fragment
 * when one is requested. The base tail comes verbatim from the catalog; the
 * model token is allowlist-checked by `modelArgsFor`, so the result is still
 * entirely composed of catalog constants.
 */
function buildInvokeArgs(agent: AgentStatus, model?: string, effort?: string): string[] {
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
  return args;
}

/** Process handle with piped stdio. stdin is already written and closed. */
export type AgentProcess = ChildProcessByStdio<Writable, Readable, Readable>;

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
  options: InvokeOptions = {},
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
    buildInvokeArgs(agent, options.model, options.effort),
  );
  const child = spawn(spec.file, spec.args, {
    cwd: options.cwd ?? process.cwd(),
    shell: spec.shell,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // If the child dies before consuming stdin (bad install, instant crash),
  // the pending write surfaces as EPIPE — swallow it; the caller already
  // observes the failure through the exit code.
  child.stdin.on("error", () => {});
  child.stdin.write(prompt, "utf8");
  child.stdin.end();
  return child;
}
