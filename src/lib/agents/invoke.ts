import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type { AgentStatus } from "./detect";

export type InvokeOptions = {
  /** Working directory for the spawned process. Defaults to process.cwd(). */
  cwd?: string;
};

/** Process handle with no writable stdin and piped stdout/stderr. */
export type AgentProcess = ChildProcessByStdio<null, Readable, Readable>;

/**
 * Spawn the agent's CLI in non-interactive mode with the prompt as a discrete
 * argv element. The caller is responsible for wiring stdout / stderr / exit /
 * error listeners on the returned ChildProcess.
 *
 * shell:false is critical — passing shell:true would re-parse the argv string
 * through the platform shell, breaking on quotes, dollar signs, backticks,
 * newlines, and other characters that legitimately appear in prompts.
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
  const args = agent.buildArgs(prompt);
  return spawn(agent.path, args, {
    cwd: options.cwd ?? process.cwd(),
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
