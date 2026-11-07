/**
 * The CLI transport's {@link Agent} adapter, kept apart from the interface it
 * implements: `agent.ts` is the vocabulary every Agent shares, and only this
 * adapter needs the spawn, collect and exit-code mapping behind it.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryAccessPreamble, type Agent, type AgentInvokeOptions } from "./agent";
import { terminalReasonOfExit } from "./cancellation";
import { collectAgentOutput } from "./collect";
import { spawnNeedsShell, type AgentStatus } from "./detect";
import { invokeAgent, shellSafePath } from "./invoke";
import { decodeStructuredStdout, structuredOutputEnabled, toWireSchema } from "./structured-output";

/**
 * Bound on an inline answer schema (ADR-0070). Windows caps a whole command
 * line at 32,767 characters and Linux one argument at 128 KiB; CodeWiki's
 * largest answer schema serializes to about 2 KB, so a schema past this bound
 * is a mistake, and it keeps the prompt contract rather than failing a spawn.
 */
const MAX_INLINE_SCHEMA_CHARS = 16_384;
/** Bound on a schema written to a file, for the same reason. */
const MAX_SCHEMA_FILE_CHARS = 262_144;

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
    async invoke(prompt, opts) {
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
      const schema = opts.outputSchema
        ? await prepareAnswerSchema(status, opts.outputSchema)
        : null;
      try {
        const child = invokeAgent(status, effective, {
          cwd: opts.cwd,
          model,
          effort,
          mcp: attachment,
          ...(schema ? { structuredOutput: schema.value } : {}),
        });
        const res = await collectAgentOutput(child, {
          signal: opts.signal,
          onChunk: opts.onChunk,
        });
        const stdout =
          schema?.decode && res.code === 0
            ? decodeStructuredStdout(res.stdout, schema.decode)
            : res.stdout;
        // A CLI cannot observe its agent's internal rounds or tool use, so
        // telemetry reports only what is real here — no fabricated parity with
        // the API adapter (COD-106).
        return {
          ...res,
          stdout,
          invocation: {
            transport: "cli",
            terminalReason: terminalReasonOfExit(res.code),
            requestChars: effective.length,
            responseChars: res.stdout.length,
            ...(opts.outputSchema ? { structuredOutput: schema ? "native" : "prompt" } : {}),
          },
        };
      } finally {
        await schema?.cleanup();
      }
    },
  };
}

type PreparedAnswerSchema = {
  /** The structured-output flag's value: the schema's JSON, or its file's path. */
  value: string;
  /** Maps the CLI's answer back onto the caller's schema, when the dialect changed its shape. */
  decode?: (value: unknown) => unknown;
  cleanup(): Promise<void>;
};

/**
 * The caller's answer schema, ready for this CLI's flag, or null when the
 * invocation keeps the prompt contract alone (ADR-0070): the CLI lacks the
 * flag, the kill switch is off, the schema has no form in the CLI's dialect,
 * it is too large, or it would have to pass through cmd.exe in a form cmd.exe
 * changes. Every "no" is the pre-ADR-0070 invocation, never a failed one.
 */
async function prepareAnswerSchema(
  status: AgentStatus,
  outputSchema: NonNullable<AgentInvokeOptions["outputSchema"]>,
): Promise<PreparedAnswerSchema | null> {
  const config = status.structuredOutput;
  if (!config || !structuredOutputEnabled()) return null;
  const wire = toWireSchema({ ...outputSchema }, config.dialect);
  if (!wire.ok) return null;
  const text = JSON.stringify(wire.schema);
  const throughShell = status.path !== null && spawnNeedsShell(status.path);

  if (config.carrier === "inline") {
    if (throughShell || text.length > MAX_INLINE_SCHEMA_CHARS) return null;
    return { value: text, decode: wire.decode, cleanup: async () => {} };
  }

  if (text.length > MAX_SCHEMA_FILE_CHARS) return null;
  let dir: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "codewiki-schema-"));
  } catch {
    return null;
  }
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  const path = join(dir, "answer-schema.json");
  if (throughShell && !shellSafePath(path)) {
    await cleanup();
    return null;
  }
  try {
    await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
  } catch {
    await cleanup();
    return null;
  }
  return { value: path, decode: wire.decode, cleanup };
}
