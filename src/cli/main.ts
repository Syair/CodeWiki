/**
 * Entry point of the headless CLI bundle (P6, ADR-0059:102), the commands
 * `codewiki <command>` runs without the web app. esbuild bundles this file
 * (lib/wiki inlined, the Next runtime excluded) to `dist/cli/cli.mjs`, which
 * bin/codewiki.mjs imports when its first argument is a reserved command
 * name; it never runs from source under tsx, for the reason scripts/
 * mcp-dev.mjs gives.
 *
 * `serve` is the web launcher itself and stays in bin/codewiki.mjs. The
 * other names are reserved now, so a directory that shares one is caught by
 * the launcher's collision error today rather than silently changing meaning
 * when its command ships.
 */

import { indexCommand, INDEX_USAGE } from "./index-command";
import { classifyError } from "@/lib/outcome";
import { CliError, EXIT, EXIT_FOR_OUTCOME, processIo, type CliIo, type ExitCode } from "./io";
import { prCommand, PR_USAGE } from "./pr";
import { prBodyCommand, PR_BODY_USAGE } from "./pr-body";
import { revalidateCommand, REVALIDATE_USAGE } from "./revalidate";
import { statusCommand, STATUS_USAGE } from "./status";
import { sweepCommand, SWEEP_USAGE } from "./sweep";

type Command = {
  run: (argv: readonly string[], io: CliIo) => Promise<ExitCode>;
  summary: string;
  usage: string;
};

/**
 * Every reserved name, in ADR-0059:102's order, with its command once it
 * ships. bin/cli-commands.mjs lists the same names for the launcher, which
 * must recognize them before this bundle loads; a test holds the two equal.
 */
export const RESERVED_COMMANDS = {
  status: {
    run: statusCommand,
    summary: "report the wiki's freshness, as /wiki/drift shows it",
    usage: STATUS_USAGE,
  },
  sweep: {
    run: (argv, io) => sweepCommand(argv, io),
    summary: "refresh the Pages whose verdict recommends it (or show which, with no --refresh)",
    usage: SWEEP_USAGE,
  },
  index: {
    run: indexCommand,
    summary: "rebuild or check the Routing map (index.json)",
    usage: INDEX_USAGE,
  },
  "check-writes": null,
  attestations: null,
  "pr-body": {
    run: prBodyCommand,
    summary: "print a PR description for a sweep's --json record",
    usage: PR_BODY_USAGE,
  },
  pr: {
    run: (argv, io) => prCommand(argv, io),
    summary: "commit the wiki dir's changes on a codewiki/* branch and open a PR",
    usage: PR_USAGE,
  },
  revalidate: {
    run: (argv, io) => revalidateCommand(argv, io),
    summary: "attest that a Page is still accurate (a person, at a terminal)",
    usage: REVALIDATE_USAGE,
  },
  acknowledge: null,
  normalize: null,
  serve: null,
} satisfies Record<string, Command | null>;

export type ReservedCommand = keyof typeof RESERVED_COMMANDS;

export function isReservedCommand(name: string): name is ReservedCommand {
  return Object.hasOwn(RESERVED_COMMANDS, name);
}

export function cliUsage(): string {
  const shipped = Object.entries(RESERVED_COMMANDS).filter(
    (entry): entry is [string, Command] => entry[1] !== null,
  );
  return [
    "Usage: codewiki <command> [options]",
    "       codewiki [serve] [path] [--port N] [--no-open]",
    "",
    "Commands:",
    ...shipped.map(([name, command]) => `  ${name.padEnd(14)}${command.summary}`),
    `  ${"serve".padEnd(14)}start the web app on a codebase (the default without a command)`,
    "",
    "Run `codewiki <command> --help` for a command's options.",
    "",
  ].join("\n");
}

/** Run one command line (without the `codewiki` itself), returning the exit status. */
export async function run(argv: readonly string[], io: CliIo = processIo()): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    io.stdout(cliUsage());
    return EXIT.ok;
  }
  if (!isReservedCommand(name)) {
    io.stderr(`codewiki: unknown command ${name} (try --help)\n`);
    return EXIT.usage;
  }
  const command: Command | null = RESERVED_COMMANDS[name];
  if (command === null) {
    io.stderr(
      name === "serve"
        ? "codewiki: serve is the web launcher; run it as `codewiki serve [path]`.\n"
        : `codewiki: ${name} is reserved for a command this version of CodeWiki does not ship yet.\n`,
    );
    return EXIT.usage;
  }
  try {
    return await command.run(rest, io);
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr(`codewiki ${name}: ${err.message}\n`);
      return err.exitCode;
    }
    const refusal = classifyError(err);
    if (refusal) {
      const issues = refusal.issues ? `: ${refusal.issues.join("; ")}` : "";
      io.stderr(`codewiki ${name}: ${refusal.message}${issues}\n`);
      return EXIT_FOR_OUTCOME[refusal.outcome];
    }
    io.stderr(`codewiki ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    return EXIT.failure;
  }
}
