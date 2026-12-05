import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  editWorkspaceConnectionOp,
  editWorkspaceExternalOp,
  workspaceMapLines,
  workspaceMapOp,
  writtenLine,
  type OwnTarget,
} from "@/lib/wiki/operations/workspace-map-ops";
import { resolveAgentWorkspaceDir, WORKSPACE_DIR_VARIABLE, WorkspaceNotConfiguredError } from "@/lib/wiki/workspace/workspace-map-agent";
import { NO_WORKSPACE_MAP } from "@/lib/wiki/workspace/workspace-map-file";
import { readWorkspaceMapFile } from "@/lib/wiki/workspace/workspace-map-store";
import { booleanFlag, parseArgs, stringFlag, type ParsedArgs } from "./args";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const WORKSPACE_MAP_USAGE = `Usage: codewiki workspace-map [show] [--json] [--workspace <dir>] [--source <dir>] [--wiki <dir>]
       codewiki workspace-map external add <key> --kind <kind> --name <name> [--note <text>]
       codewiki workspace-map external edit <key> [--kind <kind>] [--name <name>] [--note <text>]
       codewiki workspace-map external remove <key>
       codewiki workspace-map connection add <file|->
       codewiki workspace-map connection edit <connection id> <file|->
       codewiki workspace-map connection remove <connection id>

Read or change the Externals and Connections of a Workspace: what crosses its
members, kept in workspace-map.json at its save location. The CLI reads no
registry, so it is pointed at the save location by its exact path, with
--workspace or ${WORKSPACE_DIR_VARIABLE}.

An External is a system outside every member (a service, a workflow, a queue, a
scheduler or a third-party API), named by a stable key such as n8n:order-sync;
its kind is service, workflow, queue, scheduler or third-party-api. A
Connection is a link the system makes that the code does not spell out, such
as a webhook, a queue, a cron job or a workflow in another system. Its file is
JSON: { "from", "to", "verb", "note"?, "evidence"? }, an end being
{ "external": "<key>" } or { "projectId", "featureId" }, the verb one of
triggers, calls, publishes-to and consumes-from, and a citation
{ "projectId", "path", "symbol"? , "lines"? }. An edit's file gives only the
fields that change. CodeWiki mints a Connection's id.

Everything written here is marked unverified until a person approves it in the
app, which checks it against every member, or rejects it. Only an entry that is
still unverified can be removed from here; a person removes an approved one in
the app. Editing an approved one marks it unverified again. A citation of this
project's code (--source) is captured now; one of another member's is stored
uncaptured.

  --workspace <dir>  the save location (default: ${WORKSPACE_DIR_VARIABLE})
  --base <revision>  refuse the write when the file changed since this
                     revision (default: the revision read just before it)
  --json             print the result as JSON
`;

/**
 * The save location as the CLI is pointed at it: `--workspace` against the
 * shell's cwd, else the variable, which must be absolute. Refused with
 * {@link WorkspaceNotConfiguredError}, which a caller that can do without a
 * Workspace catches.
 */
export function cliWorkspaceLocation(args: ParsedArgs, io: CliIo): () => Promise<string> {
  const flag = stringFlag(args, "workspace");
  const variable = io.env[WORKSPACE_DIR_VARIABLE];
  return () =>
    resolveAgentWorkspaceDir(
      flag !== undefined
        ? { dir: resolve(io.cwd, flag), name: "--workspace" }
        : { dir: variable ?? "", name: variable?.trim() ? WORKSPACE_DIR_VARIABLE : `--workspace or ${WORKSPACE_DIR_VARIABLE}` },
    );
}

/** The save location, or a configuration error: every workspace-map command needs one. */
async function workspaceDir(args: ParsedArgs, io: CliIo): Promise<string> {
  try {
    return await cliWorkspaceLocation(args, io)();
  } catch (err) {
    if (err instanceof WorkspaceNotConfiguredError) throw new CliError(err.message, EXIT.config);
    throw err;
  }
}

/** This project's WikiTarget, or none when --source names no generated wiki: a Workspace write never needs one. */
function ownTarget(args: ParsedArgs, io: CliIo): OwnTarget {
  return () =>
    resolveCliTarget(args, io).catch((err: unknown) => {
      if (err instanceof CliError && err.exitCode === EXIT.config) return null;
      throw err;
    });
}

/** The revision a write is built on: the one given, or the file's as it reads now. */
async function baseRevision(args: ParsedArgs, location: string): Promise<string> {
  const given = stringFlag(args, "base");
  if (given !== undefined) return given;
  const load = await readWorkspaceMapFile(location);
  return load.status === "ok" ? load.revision : NO_WORKSPACE_MAP;
}

async function readJson(source: string, io: CliIo, readStdin: () => Promise<string>): Promise<Record<string, unknown>> {
  const raw = source === "-" ? await readStdin() : await readFile(resolve(io.cwd, source), "utf8");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new CliError(`the Connection is not JSON: ${(err as Error).message}`, EXIT.usage);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new CliError("the Connection is a JSON object (try --help)", EXIT.usage);
  }
  return json as Record<string, unknown>;
}

const usage = (message: string) => new CliError(`${message} (try --help)`, EXIT.usage);

export async function workspaceMapCommand(
  argv: readonly string[],
  io: CliIo,
  deps: { readStdin: () => Promise<string> } = { readStdin: readProcessStdin },
): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    workspace: "string",
    base: "string",
    kind: "string",
    name: "string",
    note: "string",
    json: "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(WORKSPACE_MAP_USAGE);
    return EXIT.ok;
  }
  const json = booleanFlag(args, "json");
  const [what = "show", op, ...rest] = args.positionals;
  const fieldFlags = (["kind", "name", "note"] as const).filter((flag) => stringFlag(args, flag) !== undefined);

  if (what === "show") {
    if (op !== undefined) throw usage("codewiki workspace-map show takes no argument");
    if (fieldFlags.length > 0 || stringFlag(args, "base") !== undefined) throw usage("show reads; it takes no --kind, --name, --note or --base");
    const result = await workspaceMapOp(await workspaceDir(args, io), ownTarget(args, io));
    if (result.status !== "ok") {
      io.stderr(`codewiki workspace-map: ${result.message}\n`);
      return EXIT.config;
    }
    io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${workspaceMapLines(result).join("\n")}\n`);
    return EXIT.ok;
  }

  if (what === "external") {
    const [key, ...extra] = rest;
    if (op !== "add" && op !== "edit" && op !== "remove") throw usage("codewiki workspace-map external takes add, edit or remove");
    if (key === undefined || extra.length > 0) throw usage(`codewiki workspace-map external ${op} takes one key`);
    if (op === "remove" && fieldFlags.length > 0) throw usage("external remove takes no --kind, --name or --note");
    const location = await workspaceDir(args, io);
    const change = {
      op,
      key,
      ...Object.fromEntries(fieldFlags.map((flag) => [flag, stringFlag(args, flag)])),
    };
    const result = await editWorkspaceExternalOp(location, await baseRevision(args, location), change);
    io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${writtenLine(result, op, `The External ${key} was`)}\n`);
    return EXIT.ok;
  }

  if (what === "connection") {
    if (op !== "add" && op !== "edit" && op !== "remove") throw usage("codewiki workspace-map connection takes add, edit or remove");
    if (fieldFlags.length > 0) throw usage("a Connection is given as a JSON file, not --kind, --name or --note");
    const expected = op === "add" ? 1 : op === "edit" ? 2 : 1;
    if (rest.length !== expected) {
      throw usage(
        op === "add"
          ? "connection add takes one JSON file, or - for stdin"
          : op === "edit"
            ? "connection edit takes a Connection id and one JSON file, or - for stdin"
            : "connection remove takes one Connection id",
      );
    }
    const location = await workspaceDir(args, io);
    const change =
      op === "add"
        ? { op, ...(await readJson(rest[0]!, io, deps.readStdin)) }
        : op === "edit"
          ? { ...(await readJson(rest[1]!, io, deps.readStdin)), op, connectionId: rest[0]! }
          : { op, connectionId: rest[0]! };
    const result = await editWorkspaceConnectionOp(location, await baseRevision(args, location), change, ownTarget(args, io));
    io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${writtenLine(result, op, `The Connection ${result.connectionId} was`)}\n`);
    return EXIT.ok;
  }

  throw usage(`codewiki workspace-map has no ${what}; it takes show, external or connection`);
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
