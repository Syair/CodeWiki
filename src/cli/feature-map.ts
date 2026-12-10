import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  diffLines,
  editFeatureMapOp,
  featureMapOp,
  type FeatureMapReadResult,
} from "@/lib/wiki/operations/feature-map-ops";
import { booleanFlag, parseArgs } from "./args";
import { cliAuthority } from "./authority";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { resolveCliTarget, TARGET_FLAGS } from "./target";
import { cliWorkspaceLocation } from "./workspace-location";

export const FEATURE_MAP_USAGE = `Usage: codewiki feature-map [<feature>] [--json] [--source <dir>] [--wiki <dir>] [--workspace <dir>]
       codewiki feature-map edit <file|-> [--dry-run] [--json] [--source <dir>] [--wiki <dir>] [--workspace <dir>]

Read the Feature map: every Feature by id, name and goal, or one Feature (by
id or exact name) in full, with the Features it hands over to and the
Features of this map that hand over to it.

\`edit\` applies an edit from a JSON file (or stdin with -): the revision it
was built on, and the Features to change, add and remove, as the Live
endpoint's edit_feature_map takes it. Only a person may write the map from
here: it needs an interactive terminal and is refused with --unattended, in a
pipe, or under CODEWIKI_AUTHORITY=unattended. An Agent edits it through the
Live endpoint as the direct change-author.

A hand-over to another project's Feature is stored in the workspace-map.json
of the Workspace that holds both projects, at the save location --workspace or
CODEWIKI_WORKSPACE_DIR names: a read shows the ones stored there, and an edit
that adds one is refused when neither is set. It is written unverified, until
a person approves it in the app.

  --workspace <dir>  the Workspace's save location (default: CODEWIKI_WORKSPACE_DIR)
  --dry-run      check the edit and print the review diff; write nothing
  --json         print the result as JSON
  --unattended   run without human authority (edit is refused)
`;

function readText(result: Extract<FeatureMapReadResult, { status: "ok" }>): string {
  if ("feature" in result) {
    const f = result.feature;
    const handsOver = f.handsOverTo.map((entry) =>
      "name" in entry
        ? entry.name
        : `${entry.featureId} of project ${entry.projectId}${entry.unverified ? " (unverified)" : ""}`,
    );
    return [
      `${f.name} (${f.featureId})`,
      `  Domain: ${f.domain ?? "none"}`,
      `  Goal: ${f.userGoal}`,
      `  Actor: ${f.actor}`,
      `  Outcome: ${f.expectedOutcome}`,
      `  Boundary: ${f.boundary}`,
      ...(f.nonGoals.length > 0 ? [`  Not part of it: ${f.nonGoals.join(" ")}`] : []),
      `  Evidence: ${f.evidence.map((entry) => entry.reference).join(", ")}`,
      `  Hands over to: ${handsOver.join("; ") || "nothing"}`,
      `  Reached from: ${f.reachedFrom.map((entry) => entry.name).join("; ") || "nothing"}`,
      `  Related: ${f.related.map((entry) => `${entry.name} (${entry.kinds.join(", ")})`).join("; ") || "nothing"}`,
      `Map revision: ${result.revision}`,
      "",
    ].join("\n");
  }
  return [
    `${result.features.length} Features at map revision ${result.revision}`,
    ...result.features.map(
      (entry) => `${entry.featureId}  ${entry.name}${entry.domain ? `  [${entry.domain}]` : ""}`,
    ),
    "",
  ].join("\n");
}

export async function featureMapCommand(
  argv: readonly string[],
  io: CliIo,
  deps: { readStdin: () => Promise<string> } = { readStdin: readProcessStdin },
): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    workspace: "string",
    json: "boolean",
    "dry-run": "boolean",
    unattended: "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(FEATURE_MAP_USAGE);
    return EXIT.ok;
  }
  const json = booleanFlag(args, "json");
  const [first, ...rest] = args.positionals;

  if (first !== "edit") {
    if (rest.length > 0) throw new CliError("codewiki feature-map takes at most one Feature (try --help)", EXIT.usage);
    if (booleanFlag(args, "dry-run")) throw new CliError("--dry-run goes with edit (try --help)", EXIT.usage);
    const result = await featureMapOp(await resolveCliTarget(args, io), {
      ...(first === undefined ? {} : { feature: first }),
      workspace: cliWorkspaceLocation(args, io),
    });
    if (result.status !== "ok") {
      io.stderr(`codewiki feature-map: ${result.message}\n`);
      return result.status === "no-such-feature" ? EXIT.usage : EXIT.config;
    }
    io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : readText(result));
    return EXIT.ok;
  }

  const [source, ...extra] = rest;
  if (!source || extra.length > 0) {
    throw new CliError("codewiki feature-map edit expects one JSON file, or - for stdin (try --help)", EXIT.usage);
  }
  const target = await resolveCliTarget(args, io);
  const authority = cliAuthority(io, { unattended: booleanFlag(args, "unattended") });
  // The integrator refuses an Unattended write itself; answering first says
  // where an Agent's edit goes instead.
  if (authority === "unattended") {
    io.stderr(
      "codewiki feature-map edit: only a person may edit the Feature map from the CLI. Run it from an " +
        "interactive terminal without --unattended; an Agent edits it through the Live endpoint's edit_feature_map.\n",
    );
    return EXIT.refused;
  }
  const raw = source === "-" ? await deps.readStdin() : await readFile(resolve(io.cwd, source), "utf8");
  let edit: unknown;
  try {
    edit = JSON.parse(raw);
  } catch (err) {
    throw new CliError(`the edit is not JSON: ${(err as Error).message}`, EXIT.usage);
  }
  const result = await editFeatureMapOp(target, edit, {
    authority,
    workspace: cliWorkspaceLocation(args, io),
    ...(booleanFlag(args, "dry-run") ? { dryRun: true } : {}),
  });
  if (json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status === "refused") {
    const problems = result.problems?.map((problem) => `\n  - ${problem}`).join("") ?? "";
    io.stderr(`codewiki feature-map edit: ${result.message}${problems}\n`);
    return EXIT.refused;
  }
  if (!json) {
    const head =
      result.status === "preview"
        ? "Dry run: nothing was written. The edit would make these changes:"
        : result.changed
          ? `Written. The map is at revision ${result.revision}.`
          : "Nothing to write: the map already reads as the edit says.";
    io.stdout(`${[head, ...diffLines(result.diff)].join("\n")}\n`);
  }
  // The map was written either way; what the Workspace did not take is said on stderr.
  if (result.status === "written" && result.crossMemberProblem) io.stderr(`codewiki feature-map edit: ${result.crossMemberProblem}\n`);
  return EXIT.ok;
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
