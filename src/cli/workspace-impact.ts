import {
  IMPACT_HINT_VERSION, MAX_IMPACT_DIFF_BYTES, MAX_IMPACT_DETAIL_REQUEST_BYTES, MAX_IMPACT_REQUEST_BYTES, WORKSPACE_IMPACT_VERSION,
  workspaceImpactDetailOp, workspaceImpactExpandOp, workspaceImpactFailure, workspaceImpactHintOp, workspaceImpactSummaryOp,
} from "@/lib/wiki/operations/workspace-impact-ops";
import { agentWorkspacePath, WORKSPACE_DIR_VARIABLE } from "@/lib/wiki/workspace/workspace-map-agent";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { parseImpactJson, readImpactInput } from "./impact-input";
import { CliError, EXIT, EXIT_FOR_OUTCOME, type CliIo, type ExitCode } from "./io";
import { cliWorkspaceConfiguration } from "./workspace-location";

export const WORKSPACE_IMPACT_USAGE = `Usage:
  codewiki workspace-impact summary --member <id> [options] commits <base> <head>
  codewiki workspace-impact summary --member <id> [options] diff <base> <worktree|external> <file|->
  codewiki workspace-impact summary --member <id> [options] seeds <file|->
  codewiki workspace-impact detail --context <file|-> [options] <item-or-evidence-id> [...]
  codewiki workspace-impact hint|auto --member <id> [options] <same input as summary>
  codewiki workspace-impact expand --context <file|-> [options] <candidate-id> [...]

Read bounded Workspace impact evidence. No browser session or model is used.
Use a Project id or opaque Workspace member id with --member. Seeds are a JSON
array of file, symbol or Feature objects. Detail takes the summary's context
object as JSON and the original item or evidence ids. Expand takes a hint's
context and up to five distinct candidate ids. Never mix contexts. On conflict
repeat the original query once or verify in source. Auto can recommend reading
source directly or requesting a full summary. An empty list cannot prove safety.

  --workspace <dir>  Exact save location (default: ${WORKSPACE_DIR_VARIABLE})
  --limits <json>    Analysis limits. V1 summary also accepts its output limits.
  --signals <json>   Hint or auto intent, scope, consumers, risk and evidence
  --budget <json>    Hint or auto maxCandidates and maxResponseBytes (default 8 and 3072)
  --include <list>   Expand sections separated by commas (sourceAnchors,relationshipPaths,freshness)
  --bytes <number>   Expand response bytes (default 6144, maximum 8192)
  --time-ms <number> Shorten the replay deadline for expand
  --json             JSON is the default for success and errors
  --help             Print this help

Exit: 0 result, 3 partial result, 64 invalid request or unknown scope,
      78 missing Workspace configuration, 2 refusal, 1 internal failure.
`;

const COMMON = { workspace: "string", json: "boolean", help: "boolean" } as const;
const HINT = { ...COMMON, member: "string", limits: "string", signals: "string", budget: "string" } as const;
const flagsFor = {
  summary: { ...COMMON, member: "string", limits: "string" },
  detail: { ...COMMON, context: "string" },
  hint: HINT, auto: HINT,
  expand: { ...COMMON, context: "string", include: "string", bytes: "string", "time-ms": "string" },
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
  const failure = workspaceImpactFailure(error);
  let code: string = failure.code;
  let message = failure.message;
  let exitCode: ExitCode;
  if (failure.code === "configuration") {
    message = `Set --workspace or ${WORKSPACE_DIR_VARIABLE} to a Workspace save directory.`;
    exitCode = EXIT.config;
  } else if (error instanceof CliError) {
    code = error.exitCode === EXIT.refused ? "interrupted" : "bad-request";
    message = error.message;
    exitCode = error.exitCode;
  } else {
    exitCode = failure.code === "internal" ? EXIT.failure : EXIT_FOR_OUTCOME[failure.code];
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
    if (action !== "summary" && action !== "detail" && action !== "hint" && action !== "auto" && action !== "expand") {
      usage("Expected summary, detail, hint, auto or expand");
    }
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

    const jsonOption = (name: string) => {
      const value = stringFlag(args, name);
      if (value === undefined) return undefined;
      if (Buffer.byteLength(value) > MAX_IMPACT_DETAIL_REQUEST_BYTES) usage(`--${name} exceeds the byte limit`);
      return parseImpactJson(value);
    };
    if (action === "summary" || action === "hint" || action === "auto") {
      const member = stringFlag(args, "member") ?? usage(action === "summary" ? "Summary requires --member" : "A hint requires --member");
      const limits = jsonOption("limits");
      const input = await summaryInput(args.positionals, io, options.signal);
      if (action !== "summary") {
        const hint = await workspaceImpactHintOp({
          version: IMPACT_HINT_VERSION, mode: action, member, input, limits,
          budget: jsonOption("budget"), signals: jsonOption("signals"),
        }, options);
        io.stdout(JSON.stringify(hint) + "\n");
        return hint.status === "bounded" ? EXIT.ok : EXIT.partial;
      }
      const summary = await workspaceImpactSummaryOp({ version: WORKSPACE_IMPACT_VERSION, member, input, limits }, options);
      io.stdout(JSON.stringify(summary) + "\n");
      const partial = summary.coverage.some(({ status }) => status !== "searched" && status !== "searched-without-matches");
      return partial || summary.omittedItems ? EXIT.partial : EXIT.ok;
    }

    const file = stringFlag(args, "context") ?? usage(action === "detail" ? "Detail requires --context" : "Expand requires --context");
    if (!args.positionals.length) {
      usage(action === "detail" ? "Detail requires at least one item or evidence id" : "Expand requires at least one candidate id");
    }
    const context = parseImpactJson(await readImpactInput(file, MAX_IMPACT_DETAIL_REQUEST_BYTES, io, options.signal));
    if (action === "expand") {
      const result = await workspaceImpactExpandOp({
        version: IMPACT_HINT_VERSION, mode: action, context, ids: args.positionals,
        include: stringFlag(args, "include")?.split(","), maxResponseBytes: jsonOption("bytes"), timeMs: jsonOption("time-ms"),
      }, options);
      io.stdout(JSON.stringify(result) + "\n");
      return result.status === "bounded" ? EXIT.ok : EXIT.partial;
    }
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
