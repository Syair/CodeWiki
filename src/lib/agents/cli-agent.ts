/**
 * The CLI transport's {@link Agent} adapter, kept apart from the interface it
 * implements: `agent.ts` is the vocabulary every Agent shares, and only this
 * adapter needs the spawn, collect and exit-code mapping behind it.
 */

import { repositoryAccessPreamble, type Agent } from "./agent";
import { terminalReasonOfExit } from "./cancellation";
import { collectAgentOutput } from "./collect";
import type { AgentStatus } from "./detect";
import { invokeAgent } from "./invoke";

/**
 * Production adapter: spawn the selected CLI and collect its output. Throws if
 * the agent isn't available — callers resolve and availability-check an
 * `AgentStatus` (detect.ts) first, then wrap it here. An optional `model` binds
 * a `--model` selection to every invocation; it is validated against the
 * agent's catalog allowlist at spawn time (see invoke.ts / catalog.ts).
 */
export function createCliAgent(
  status: AgentStatus,
  model?: string,
  effort?: string,
): Agent {
  if (status.transport !== "cli") {
    throw new Error(`Agent "${status.id}" is not a CLI process`);
  }
  if (!status.available) {
    throw new Error(
      `Agent "${status.id}" is not available — binary "${status.binary}" was not found on PATH.`,
    );
  }
  return {
    id: status.id,
    version: status.version,
    model: model ?? null,
    effort: effort ?? null,
    toolChannel: status.mcp ? "mcp" : null,
    async invoke(prompt, opts = {}) {
      // Advisory-only: the CLI transport cannot hard-enforce a repository
      // access policy (see RepositoryAccessPolicy). A toolset attachment is
      // the exception — `--allowedTools` is a hard allowlist (ADR-0052) —
      // and it supersedes the policy preamble: the toolset is the access
      // decision for that invocation.
      const attachment =
        opts.toolset?.cli && status.mcp
          ? {
              configPath: opts.toolset.cli.mcpConfigPath,
              allowedTools: opts.toolset.cli.allowedTools,
            }
          : undefined;
      const preamble = attachment
        ? null
        : repositoryAccessPreamble(opts.repositoryAccess);
      const effective = preamble ? `${preamble}\n\n${prompt}` : prompt;
      const child = invokeAgent(status, effective, {
        cwd: opts.cwd,
        model,
        effort,
        mcp: attachment,
      });
      const res = await collectAgentOutput(child, {
        signal: opts.signal,
        onChunk: opts.onChunk,
      });
      // A CLI cannot observe its agent's internal rounds or tool use, so
      // telemetry reports only what is real here — no fabricated parity with
      // the API adapter (COD-106).
      return {
        ...res,
        invocation: {
          transport: "cli",
          terminalReason: terminalReasonOfExit(res.code),
          requestChars: effective.length,
          responseChars: res.stdout.length,
        },
      };
    },
  };
}
