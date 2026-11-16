import {
  parseProjectId,
  readWikiProjectId,
  type ProjectIdRequest,
} from "@/lib/wiki/placement/policy";
import { PROJECT_ID_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { wikiPolicyPath } from "@/lib/wiki/store/layout";
import { booleanFlag, parseArgs, stringFlag, type ParsedArgs } from "./args";
import { cliAuthority } from "./authority";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const PROJECT_ID_USAGE = `Usage: codewiki project-id [--source <dir>] [--wiki <dir>]
       codewiki project-id --init
       codewiki project-id --fork <id>

Print the wiki's Project id: the stable identifier of the documented
project, kept in the wiki dir's policy.json ("project": {"id": ...}) so
every checkout on every machine shares it. Printing never writes; a wiki
with no id yet exits 1.

  --init         mint an id when the wiki has none. An existing id is kept
                 and printed, so a second run changes nothing
  --fork <id>    this wiki is an independent fork or copy: replace <id>,
                 the id it holds now, with a new one. Links that carry
                 <id> stop naming this wiki
  --unattended   run without human authority (--init and --fork are refused)

--init and --fork need a person: they are refused in a pipe, with
--unattended, or under CODEWIKI_AUTHORITY=unattended.
`;

export async function projectIdCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    init: "boolean",
    fork: "string",
    unattended: "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(PROJECT_ID_USAGE);
    return EXIT.ok;
  }
  if (args.positionals.length > 0) {
    throw new CliError("codewiki project-id takes no argument (try --help)", EXIT.usage);
  }
  const request = requestOf(args);
  const { wikiDir } = await resolveCliTarget(args, io);
  const policyFile = wikiPolicyPath(wikiDir);
  const unusable = (raw: unknown): CliError =>
    new CliError(
      `${policyFile} holds an unusable project.id (${JSON.stringify(raw)}). A Project id is ` +
        "the 26-character id CodeWiki mints. Correct it, or remove the key and run " +
        "`codewiki project-id --init`. Nothing was written.",
      EXIT.config,
    );
  const unreadable = (problem: string): CliError =>
    new CliError(
      `${problem} CodeWiki neither reads nor mints a Project id until that is repaired. ` +
        "Nothing was written.",
      EXIT.config,
    );

  if (request === null) {
    const reading = await readWikiProjectId(wikiDir);
    switch (reading.kind) {
      case "valid":
        io.stdout(`${reading.id}\n`);
        return EXIT.ok;
      case "absent":
        throw new CliError(
          "this wiki has no Project id yet. Mint one from an interactive terminal with " +
            "`codewiki project-id --init`.",
          EXIT.failure,
        );
      case "invalid":
        throw unusable(reading.raw);
      case "corrupt":
      case "unreadable":
        throw unreadable(reading.problem);
    }
  }

  const authority = cliAuthority(io, { unattended: booleanFlag(args, "unattended") });
  const result = await establishProjectId(wikiDir, { authority, request });
  switch (result.status) {
    case "kept":
      io.stdout(`${result.id}\n`);
      return EXIT.ok;
    case "minted":
      io.stdout(`${result.id}\n`);
      io.stderr(
        `Minted Project id ${result.id} in ${policyFile}. Commit the file so every checkout shares it.\n`,
      );
      return EXIT.ok;
    case "forked":
      io.stdout(`${result.id}\n`);
      io.stderr(
        `Replaced Project id ${result.from} with ${result.id} in ${policyFile}. Commit the file. ` +
          `Links that carry ${result.from} no longer name this wiki.\n`,
      );
      return EXIT.ok;
    case "forbidden":
      throw new CliError(
        `${PROJECT_ID_FORBIDDEN} Run it from an interactive terminal without --unattended.`,
        EXIT.refused,
      );
    case "busy":
      throw new CliError(
        "another CodeWiki process is writing this wiki. Nothing was written; retry.",
        EXIT.refused,
      );
    case "fork-mismatch":
      throw new CliError(
        result.found === null
          ? "this wiki has no Project id to replace. `codewiki project-id --init` mints its first."
          : `this wiki's Project id is ${result.found}, not the one --fork named. Nothing was ` +
            `written. If an earlier --fork minted ${result.found}, the fork is already done.`,
        EXIT.refused,
      );
    case "invalid":
      throw unusable(result.raw);
    case "corrupt":
    case "unreadable":
      throw unreadable(result.problem);
    case "unwritable":
      throw new CliError(`${result.problem} Nothing was written.`, EXIT.failure);
    case "no-wiki":
      throw new CliError(`wiki directory ${wikiDir} does not exist.`, EXIT.config);
  }
}

/** The write the flags ask for, or null for a plain read. */
function requestOf(args: ParsedArgs): ProjectIdRequest | null {
  const init = booleanFlag(args, "init");
  const fork = stringFlag(args, "fork");
  if (fork === undefined) return init ? { kind: "init" } : null;
  if (init) throw new CliError("--init and --fork cannot be combined", EXIT.usage);
  const from = parseProjectId(fork);
  if (from === null) {
    throw new CliError(
      "--fork expects the Project id this wiki holds now; `codewiki project-id` prints it",
      EXIT.usage,
    );
  }
  return { kind: "fork", from };
}
