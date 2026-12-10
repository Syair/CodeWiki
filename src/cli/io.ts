import type { FailureOutcome } from "@/lib/outcome";
import type { Readable } from "node:stream";

/**
 * What a CLI command may touch of its process, passed in so a test drives a
 * command exactly as the bundle does without spawning one. Commands never
 * read `process.*` themselves.
 */
export type CliIo = {
  /** Writes one chunk to stdout as is; commands add their own newlines. */
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The directory relative `--source`/`--wiki` paths resolve against. */
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  stdin?: Readable;
  startCancellation?: () => { signal: AbortSignal; dispose: () => void };
  /**
   * A person at a terminal: stdin is a TTY. Human authority needs it;
   * stdout is not asked, so `--json > out.json` typed by a
   * person stays theirs.
   */
  interactive: boolean;
};

export function processIo(): CliIo {
  return {
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    cwd: process.cwd(),
    env: process.env,
    stdin: process.stdin,
    startCancellation: () => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.on("SIGINT", abort);
      process.on("SIGTERM", abort);
      return {
        signal: controller.signal,
        dispose() {
          process.off("SIGINT", abort);
          process.off("SIGTERM", abort);
        },
      };
    },
    interactive: process.stdin.isTTY === true,
  };
}

/**
 * The exit statuses every command shares, so a CI step can branch on them
 * without parsing output. `refused` and `partial` belong to `sweep` (P6's
 * design), and `usage` and `config` take the sysexits values so they can never
 * be mistaken for either.
 */
export const EXIT = {
  ok: 0,
  /** The command ran and its answer is "no": a check that found a difference. */
  failure: 1,
  refused: 2,
  partial: 3,
  /** Unknown command or flag, or a malformed value. */
  usage: 64,
  /** The target cannot be read as a CodeWiki project. */
  config: 78,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * Each refusal class as an exit status: the one table every command answers
 * an operation's refusal by. A command line names things by its flags and
 * arguments, so one that names nothing (`--agent nosuch`) is a usage error
 * like one that is malformed; a refusal of a well-formed request is `refused`.
 */
export const EXIT_FOR_OUTCOME: Record<FailureOutcome, ExitCode> = {
  "bad-request": EXIT.usage,
  "not-found": EXIT.usage,
  conflict: EXIT.refused,
  forbidden: EXIT.refused,
  busy: EXIT.refused,
};

/** A refusal a command raises to end the run with its message and status. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode,
  ) {
    super(message);
    this.name = "CliError";
  }
}
