/**
 * Entry point of the headless CLI bundle (P6), the commands
 * `codewiki <command>` runs without the web app. esbuild bundles this file
 * (lib/wiki inlined, the Next runtime excluded) to `dist/cli/cli.mjs`, which
 * bin/codewiki.mjs imports when its first argument is a reserved command
 * name; it never runs from source under tsx, for the reason scripts/
 * mcp-dev.mjs gives.
 *
 * `serve` is the web launcher itself and stays in bin/codewiki.mjs.
 */

import { RESERVED_COMMAND_NAMES } from "../../bin/command-names.mjs";
import { featureMapCommand, FEATURE_MAP_USAGE } from "./feature-map";
import { indexCommand, INDEX_USAGE } from "./index-command";
import { classifyError } from "@/lib/outcome";
import { CliError, EXIT, EXIT_FOR_OUTCOME, processIo, type CliIo, type ExitCode } from "./io";
import { prCommand, PR_USAGE } from "./pr";
import { prBodyCommand, PR_BODY_USAGE } from "./pr-body";
import { projectIdCommand, PROJECT_ID_USAGE } from "./project-id";
import { revalidateCommand, REVALIDATE_USAGE } from "./revalidate";
import { statusCommand, STATUS_USAGE } from "./status";
import { sweepCommand, SWEEP_USAGE } from "./sweep";
import { workspaceMapCommand, WORKSPACE_MAP_USAGE } from "./workspace-map";
import { workspaceDiscoveryCommand, WORKSPACE_DISCOVERY_USAGE } from "./workspace-discovery";
import { workspaceImpactCommand, WORKSPACE_IMPACT_USAGE } from "./workspace-impact";

type Command = {
  run: (argv: readonly string[], io: CliIo) => Promise<ExitCode>;
  summary: string;
  usage: string;
};

type ReservedCommand = (typeof RESERVED_COMMAND_NAMES)[number];

/**
 * Every reserved name (bin/command-names.mjs, which the launcher reads too)
 * with its command once it ships, null until then.
 */
const RESERVED_COMMANDS = {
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
  "project-id": {
    run: projectIdCommand,
    summary: "print the wiki's Project id, or mint it with --init",
    usage: PROJECT_ID_USAGE,
  },
  "feature-map": {
    run: (argv, io) => featureMapCommand(argv, io),
    summary: "read the Feature map or one Feature, or apply an edit to it (a person, at a terminal)",
    usage: FEATURE_MAP_USAGE,
  },
  "workspace-map": {
    run: (argv, io) => workspaceMapCommand(argv, io),
    summary: "read a Workspace's Externals and Connections, or add, edit or remove one (marked unverified)",
    usage: WORKSPACE_MAP_USAGE,
  },
  "workspace-discovery": {
    run: workspaceDiscoveryCommand,
    summary: "start or read a Relationship Discovery Run for human review in the app",
    usage: WORKSPACE_DISCOVERY_USAGE,
  },
  "workspace-impact": {
    run: workspaceImpactCommand,
    summary: "summarize potential Workspace impact and expand its evidence",
    usage: WORKSPACE_IMPACT_USAGE,
  },
  serve: null,
} satisfies Record<ReservedCommand, Command | null>;

function isReservedCommand(name: string): name is ReservedCommand {
  return Object.hasOwn(RESERVED_COMMANDS, name);
}

function cliUsage(): string {
  const shipped = RESERVED_COMMAND_NAMES.flatMap((name) => {
    const command: Command | null = RESERVED_COMMANDS[name];
    return command ? [[name, command] as const] : [];
  });
  const width = Math.max(...shipped.map(([name]) => name.length)) + 2;
  return [
    "Usage: codewiki <command> [options]",
    "       codewiki [serve] [path] [--port N] [--no-open]",
    "",
    "Commands:",
    ...shipped.map(([name, command]) => `  ${name.padEnd(width)}${command.summary}`),
    `  ${"serve".padEnd(width)}start the web app on a codebase (the default without a command)`,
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
    io.stderr("codewiki: serve is the web launcher; run it as `codewiki serve [path]`.\n");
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
