import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { AgentStatus } from "./detect";
import { spawnSpecFor } from "./detect";

export type InvokeOptions = {
  /** Working directory for the spawned process. Defaults to process.cwd(). */
  cwd?: string;
};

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
  if (!agent.available || !agent.path) {
    throw new Error(
      `Agent "${agent.id}" is not available — binary "${agent.binary}" was not found on PATH.`,
    );
  }
  const spec = spawnSpecFor(agent.path, agent.invokeArgs);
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
