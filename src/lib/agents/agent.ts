/**
 * The **Agent** port — the single seam through which every generation pipeline
 * invokes a coding-agent CLI (ADR-0006).
 *
 * Before this, four call sites (outline survey/outline passes, area naming,
 * per-page generation, area-detail) each reached past their own interface to
 * `invokeAgent` + `collectAgentOutput` directly, so the only test surface for
 * *all* AI generation was a real `claude`/`codex` on PATH. The port turns that
 * into one injected dependency with two adapters:
 *
 *   - {@link createCliAgent}  — production: spawns the selected CLI and collects
 *     its output (with the runaway-output caps).
 *   - {@link createFakeAgent} — tests: scripted responses, no process, records
 *     every call so a pipeline's retries / validation loops / streaming /
 *     cancellation can be driven with no CLI on PATH.
 *
 * The port exposes only what callers actually read — `id`, `version`, and the
 * capability to `invoke`. Detection details (`available` / `path` / `binary` /
 * `invokeArgs`) and the output caps (`MAX_STDOUT_CHARS`, `AgentOutputLimitError`)
 * stay behind the CLI adapter as internals — nothing catches the cap error.
 *
 * The {@link Agent} interface subsumes the old `Invoke` / `InvokeResult` types
 * that `area-outline` first proved.
 */

import { invokeAgent } from "./invoke";
import { collectAgentOutput, type CollectResult } from "./collect";
import type { AgentStatus } from "./detect";

export type AgentInvokeOptions = {
  /** Working directory for the run. Defaults to process.cwd(). */
  cwd?: string;
  /** SIGTERMs the underlying child when it fires; the run resolves via its code. */
  signal?: AbortSignal;
  /** Called with each stdout chunk as it arrives (live progress UIs). */
  onChunk?: (chunk: string) => void;
};

/** stdout/stderr/exit code of one invocation. `code` is null if the process
 * was killed by a signal before exiting cleanly. */
/** Exact provider-reported usage when an adapter can expose it. CLI adapters
 * remain text-only and omit this field. Counts are cumulative for the complete
 * invocation, including any internal repository-tool rounds. */
export type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
};

export type AgentResult = CollectResult & { usage?: AgentUsage };

/**
 * One coding-agent invocation behind a single method. The prompt travels over
 * stdin (never argv/shell — see catalog.ts); stdout / stderr / exit come back.
 */
export interface Agent {
  /** Stable catalog id ("claude", "codex"). */
  readonly id: string;
  /** Probed version string, or null if the probe failed. */
  readonly version: string | null;
  /** The bound `--model` selection for this agent, or null for the CLI default. */
  readonly model: string | null;
  /** The bound effort level, or null when the CLI decides. */
  readonly effort: string | null;
  invoke(prompt: string, opts?: AgentInvokeOptions): Promise<AgentResult>;
}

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
    invoke(prompt, opts = {}) {
      const child = invokeAgent(status, prompt, { cwd: opts.cwd, model, effort });
      return collectAgentOutput(child, {
        signal: opts.signal,
        onChunk: opts.onChunk,
      });
    },
  };
}

/** A scripted response: a full result, or a bare string (⇒ `{ stdout, code 0 }`). */
export type FakeResponse = string | Partial<AgentResult>;

export type FakeAgentSpec = {
  id?: string;
  version?: string | null;
  /**
   * What each invocation returns:
   *   - a single {@link FakeResponse} reused for every call,
   *   - an array consumed FIFO (one entry per call; throws once exhausted),
   *   - or `(prompt, callIndex) => FakeResponse`.
   */
  respond:
    | FakeResponse
    | FakeResponse[]
    | ((prompt: string, index: number) => FakeResponse);
};

export type FakeAgentCall = { prompt: string; opts: AgentInvokeOptions };

/** Test adapter: an {@link Agent} that records every call it received. */
export type FakeAgent = Agent & { readonly calls: FakeAgentCall[] };

function normalizeResponse(r: FakeResponse): AgentResult {
  if (typeof r === "string") return { stdout: r, stderr: "", code: 0 };
  return {
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    code: r.code ?? 0,
    ...(r.usage ? { usage: r.usage } : {}),
  };
}

/**
 * Test adapter for the Agent port — no process, no PATH. Streams `stdout` to
 * `onChunk` (so progress consumers behave as with the real CLI) and honours an
 * aborted signal by reporting the SIGTERM exit code (143), matching how
 * `collectAgentOutput` resolves a cancelled CLI run.
 */
export function createFakeAgent(spec: FakeAgentSpec): FakeAgent {
  const calls: FakeAgentCall[] = [];
  const { respond } = spec;
  const queue = Array.isArray(respond) ? [...respond] : null;
  let index = 0;

  return {
    id: spec.id ?? "fake",
    version: spec.version === undefined ? "fake-1.0" : spec.version,
    model: null,
    effort: null,
    calls,
    async invoke(prompt, opts = {}) {
      const i = index++;
      calls.push({ prompt, opts });

      let raw: FakeResponse;
      if (Array.isArray(respond)) {
        if (queue!.length === 0) {
          throw new Error(
            `createFakeAgent: no scripted response for call #${i + 1}`,
          );
        }
        raw = queue!.shift()!;
      } else if (typeof respond === "function") {
        raw = respond(prompt, i);
      } else {
        raw = respond;
      }

      const result = normalizeResponse(raw);
      // Stream first so a test that aborts from inside onChunk (the cancel
      // pattern) is observed before we map the abort to exit code 143.
      if (result.stdout && opts.onChunk) opts.onChunk(result.stdout);
      if (opts.signal?.aborted) {
        return { stdout: result.stdout, stderr: result.stderr, code: 143 };
      }
      return result;
    },
  };
}
