import { DiscoveryReadInput, DiscoveryStartInput, type DiscoveryAgentResult } from "@/lib/wiki/relationship-discovery/agent-contract";
import { workspaceDiscovery } from "@/lib/wiki/operations/workspace-discovery-ops";
import { agentWorkspacePath } from "@/lib/wiki/workspace/workspace-map-agent";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { cliWorkspaceConfiguration } from "./workspace-location";

export const WORKSPACE_DISCOVERY_USAGE = `Usage:
  codewiki workspace-discovery start --agent <claude|codex|deepseek> [--workspace <dir>] [--json]
  codewiki workspace-discovery read --run <run-id> [--workspace <dir>] [--json]

Use the app started by codewiki serve and its registered Workspace save location
(--workspace or CODEWIKI_WORKSPACE_DIR). Claude and Codex prepare evidence only.
DeepSeek can send evidence to the configured API and incur model costs.

Read the returned run id in a later command while the same app is running.
Only a person in the Workspace Map can approve or discard the pending proposal.
`;

function describe({ run, reviewUrl }: DiscoveryAgentResult): string {
  const rows = run.proposal?.rows ?? [];
  const gaps = run.diagnostics;
  return [
    `Run ${run.id} (${run.phase}, ${run.step}, ${run.diagnostics.mode})`,
    ...(run.error ? [JSON.stringify(run.error)] : []),
    ...rows.map(row => `${row.candidateId}  ${JSON.stringify(row.from.featureName)} → ${JSON.stringify(row.to.featureName)}  ${row.decision}`),
    `${rows.length} rows, ${gaps.gaps.length + gaps.gapsOmitted} gaps, ${gaps.remainingUnattempted} unattempted. Use --json for evidence and limits.`,
    `Read again with codewiki workspace-discovery read --run ${run.id} and the same Workspace.`,
    `Review in the app at ${reviewUrl}`,
    "",
  ].join("\n");
}

export async function workspaceDiscoveryCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(WORKSPACE_DISCOVERY_USAGE);
    return EXIT.ok;
  }
  const [action, ...rest] = argv;
  if (action !== "start" && action !== "read") throw new CliError("Choose start or read (try --help).", EXIT.usage);
  const args = parseArgs(rest, { workspace: "string", json: "boolean", [action === "start" ? "agent" : "run"]: "string" });
  if (args.positionals.length) throw new CliError("Unexpected argument (try --help).", EXIT.usage);
  const input = action === "start"
    ? { action, ...DiscoveryStartInput.parse({ agentId: stringFlag(args, "agent") }) } as const
    : { action, ...DiscoveryReadInput.parse({ runId: stringFlag(args, "run") }) } as const;
  const location = agentWorkspacePath(cliWorkspaceConfiguration(args, io));
  const cancel = io.startCancellation?.();
  try {
    const result = await workspaceDiscovery(location, input, cancel?.signal);
    io.stdout(booleanFlag(args, "json") ? JSON.stringify(result) + "\n" : describe(result));
    return result.run.phase === "error" || result.run.phase === "cancelled" ? EXIT.failure : EXIT.ok;
  } finally {
    cancel?.dispose();
  }
}
