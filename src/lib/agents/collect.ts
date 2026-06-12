/**
 * Collect a spawned agent's stdio to completion, with hard caps so a runaway
 * agent (looping output, megabytes of repeated errors) cannot OOM the server.
 * Shared by the outline pipeline and the per-page generation pipeline, which
 * previously each had their own uncapped copy of this loop.
 *
 * Caps compare accumulated string length, which approximates bytes within 2×
 * — exact accounting isn't worth the cost for a safety guard.
 */

import type { ChildProcess } from "node:child_process";

/** stdout is the product; past this size the run cannot succeed anyway. */
export const MAX_STDOUT_CHARS = 10 * 1024 * 1024;
/** stderr is diagnostics only — keep the head, drop the rest. */
export const MAX_STDERR_CHARS = 1024 * 1024;

export class AgentOutputLimitError extends Error {
  constructor(limit: number) {
    super(
      `Agent output exceeded ${Math.round(limit / (1024 * 1024))}MB — process killed. The agent is likely stuck in a loop; try again or switch agents.`,
    );
    this.name = "AgentOutputLimitError";
  }
}

export type CollectResult = {
  stdout: string;
  stderr: string;
  code: number | null;
};

export type CollectOptions = {
  /** SIGTERMs the child when this fires; the run resolves via its exit code. */
  signal?: AbortSignal;
  /** Called with each stdout chunk as it arrives (live progress UIs). */
  onChunk?: (chunk: string) => void;
  maxStdoutChars?: number;
  maxStderrChars?: number;
};

export function collectAgentOutput(
  child: ChildProcess,
  options: CollectOptions = {},
): Promise<CollectResult> {
  const {
    signal,
    onChunk,
    maxStdoutChars = MAX_STDOUT_CHARS,
    maxStderrChars = MAX_STDERR_CHARS,
  } = options;
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let stderrTruncated = false;
    let settled = false;

    const kill = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already dead
      }
    };
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener("abort", kill, { once: true });
    }
    const settle = () => {
      settled = true;
      if (signal) signal.removeEventListener("abort", kill);
    };

    child.stdout?.on("data", (b: Buffer) => {
      if (settled) return;
      const s = b.toString("utf8");
      stdout += s;
      onChunk?.(s);
      if (stdout.length > maxStdoutChars) {
        settle();
        kill();
        reject(new AgentOutputLimitError(maxStdoutChars));
      }
    });
    child.stderr?.on("data", (b: Buffer) => {
      if (settled || stderrTruncated) return;
      stderr += b.toString("utf8");
      if (stderr.length > maxStderrChars) {
        stderr = `${stderr.slice(0, maxStderrChars)}\n…[stderr truncated]`;
        stderrTruncated = true;
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settle();
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settle();
      resolve({ stdout, stderr, code });
    });
  });
}
