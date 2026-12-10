import { classifyError } from "@/lib/outcome";
import {
  MAX_IMPACT_DIFF_BYTES, MAX_IMPACT_DETAIL_REQUEST_BYTES, MAX_IMPACT_REQUEST_BYTES, WORKSPACE_IMPACT_VERSION,
  workspaceImpactDetailOp, workspaceImpactSummaryOp,
} from "@/lib/wiki/operations/workspace-impact-ops";
import { agentWorkspacePath, WorkspaceNotConfiguredError, WORKSPACE_DIR_VARIABLE } from "@/lib/wiki/workspace/workspace-map-agent";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { parseImpactJson, readImpactInput } from "./impact-input";
import { CliError, EXIT, EXIT_FOR_OUTCOME, type CliIo, type ExitCode } from "./io";
import { cliWorkspaceConfiguration } from "./workspace-location";

export const WORKSPACE_IMPACT_USAGE = `Usage:
  codewiki workspace-impact summary --member <id> [options] commits <base> <head>
  codewiki workspace-impact summary --member <id> [options] diff <base> <worktree|external> <file|->
  codewiki workspace-impact summary --member <id> [options] seeds <file|->
  codewiki workspace-impact detail --context <file|-> [options] <item-or-evidence-id> [...]

Read bounded Workspace impact evidence. No browser session or model is used.
Use a Project id or opaque Workspace member id with --member. Seeds are a JSON
array of file, symbol or Feature objects. Detail takes the summary's context
object as JSON and the original item or evidence ids. A changed or evicted
context requires a new summary.

  --workspace <dir>  Exact save location (default: ${WORKSPACE_DIR_VARIABLE})
  --limits <json>    V1 limit overrides for summary and its future detail calls
  --json             JSON is the default for success and errors
  --help             Print this help

Exit: 0 result, 3 partial result, 64 invalid request or unknown scope,
      78 missing Workspace configuration, 2 refusal, 1 internal failure.
`;

const COMMON = { workspace: "string", json: "boolean", help: "boolean" } as const;
const flagsFor = {
  summary: { ...COMMON, member: "string", limits: "string" },
  detail: { ...COMMON, context: "string" },
} as const;

function usage(message: string): never {
  throw new CliError(`${message} (try --help).`, EXIT.usage);
}

async function summaryInput(args: string[], io: CliIo, signal?: AbortSignal): Promise<unknown> {
  const [kind, ...values] = args;
  if (kind === "commits" && values.length === 2) {
    const [base, head] = values;
    return { kind, base, head };
  }
  if (kind === "diff" && values.length === 3) {
    const [base, source, file] = values;
    if (source !== "worktree" && source !== "external") usage("Diff provenance must be worktree or external");
    return { kind, base, source, diff: await readImpactInput(file!, MAX_IMPACT_DIFF_BYTES, io, signal) };
  }
  if (kind === "seeds" && values.length === 1) {
    return { kind, seeds: parseImpactJson(await readImpactInput(values[0]!, MAX_IMPACT_REQUEST_BYTES, io, signal)) };
  }
  return usage("Expected commits <base> <head>, diff <base> <worktree|external> <file|->, or seeds <file|->");
}

function printError(error: unknown, io: CliIo): ExitCode {
  const classified = classifyError(error);
  let code: string = classified?.outcome ?? "internal";
  let message = classified?.issues ? "Invalid Workspace impact V1 request." : classified?.message ?? "Workspace impact failed unexpectedly.";
  let exitCode: ExitCode = classified ? EXIT_FOR_OUTCOME[classified.outcome] : EXIT.failure;
  if (error instanceof WorkspaceNotConfiguredError) {
    code = "configuration";
    message = `Set --workspace or ${WORKSPACE_DIR_VARIABLE} to a Workspace save directory.`;
    exitCode = EXIT.config;
  } else if (error instanceof CliError) {
    code = error.exitCode === EXIT.refused ? "interrupted" : "bad-request";
    message = error.message;
    exitCode = error.exitCode;
  }
  io.stdout(JSON.stringify({ version: WORKSPACE_IMPACT_VERSION, error: { code, message } }) + "\n");
  io.stderr(`codewiki workspace-impact: ${message}\n`);
  return exitCode;
}

export async function workspaceImpactCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [action, ...rest] = argv;
  const cancellation = io.startCancellation?.();
  try {
    if (action === "--help" || action === "-h") {
      io.stdout(WORKSPACE_IMPACT_USAGE);
      return EXIT.ok;
    }
    if (action !== "summary" && action !== "detail") usage("Expected summary or detail");
    let args;
    try {
      args = parseArgs(rest, flagsFor[action]);
    } catch (error) {
      if (error instanceof CliError) usage("Invalid command options");
      throw error;
    }
    if (booleanFlag(args, "help")) {
      io.stdout(WORKSPACE_IMPACT_USAGE);
      return EXIT.ok;
    }
    const options = { workspaceLocation: agentWorkspacePath(cliWorkspaceConfiguration(args, io)), signal: cancellation?.signal };

    if (action === "summary") {
      const member = stringFlag(args, "member") ?? usage("Summary requires --member");
      const rawLimits = stringFlag(args, "limits");
      if (rawLimits !== undefined && Buffer.byteLength(rawLimits) > MAX_IMPACT_DETAIL_REQUEST_BYTES) usage("--limits exceeds the byte limit");
      const limits = rawLimits === undefined ? undefined : parseImpactJson(rawLimits);
      const input = await summaryInput(args.positionals, io, options.signal);
      const summary = await workspaceImpactSummaryOp({ version: WORKSPACE_IMPACT_VERSION, member, input, limits }, options);
      io.stdout(JSON.stringify(summary) + "\n");
      const partial = summary.coverage.some(({ status }) => status !== "searched" && status !== "searched-without-matches");
      return partial || summary.omittedItems ? EXIT.partial : EXIT.ok;
    }

    const file = stringFlag(args, "context") ?? usage("Detail requires --context");
    if (!args.positionals.length) usage("Detail requires at least one item or evidence id");
    const context = parseImpactJson(await readImpactInput(file, MAX_IMPACT_DETAIL_REQUEST_BYTES, io, options.signal));
    const detail = await workspaceImpactDetailOp({
      version: WORKSPACE_IMPACT_VERSION, context, ids: args.positionals,
    }, options);
    io.stdout(JSON.stringify(detail) + "\n");
    return detail.omittedEvidence || detail.omittedPaths ? EXIT.partial : EXIT.ok;
  } catch (error) {
    return printError(error, io);
  } finally {
    cancellation?.dispose();
  }
}
