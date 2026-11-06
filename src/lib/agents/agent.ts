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
import { CANCELLED_EXIT_CODE, terminalReasonOfExit } from "./cancellation";
import { collectAgentOutput, type CollectResult } from "./collect";
import type { AgentStatus } from "./detect";
import type { NativeRuntimePolicy } from "./runtime/policy";

/**
 * Task-scoped repository access for one invocation (COD-105, ADR-0043).
 *
 *   - `none`   — the prompt is self-contained; the Agent must not read the
 *     repository. API adapters send no repository tools or repository system
 *     instruction; CLI adapters receive an advisory preamble (see below).
 *   - `scoped` — repository reads are restricted to the given project-relative
 *     paths (each entry allows the exact file, or everything under it when it
 *     names a directory). Paths are normalized before enforcement; entries that
 *     do not survive normalization (traversal, absolute paths) are dropped, so
 *     a bad allowlist fails closed rather than widening.
 *   - `full`   — the pre-COD-105 behavior: the whole tracked-file universe,
 *     still behind ADR-0042's containment gates.
 *
 * **Default**: an omitted policy means `full`. That is the documented safe
 * default for existing callers — generation pipelines rely on unrestricted
 * (but still bounded) repository evidence, and narrowing them is an explicit
 * caller opt-in, never an ambient change.
 *
 * **Enforcement strength is transport-specific.** API adapters (DeepSeek)
 * hard-enforce the policy in request construction and in the tool executor.
 * CLI adapters cannot: the spawned CLI owns its own filesystem tools, and the
 * catalog's fixed-argv model (ADR-0006) has no allowlisted flag to restrict
 * them. The strongest supported equivalent is a prompt preamble
 * ({@link repositoryAccessPreamble}), which is advisory only — a CLI Agent
 * under `none`/`scoped` is *instructed*, not *prevented*. Callers that need
 * hard isolation must use an API Agent.
 */
export type RepositoryAccessPolicy =
  | { mode: "none" }
  | { mode: "scoped"; paths: readonly string[] }
  | { mode: "full" };

/**
 * The pipeline stages an invocation can be attributed to. Closed, so a sink
 * that buckets by stage (Planning cost, the bench trace) sees every label a
 * caller can send; `other` is the label for work no stage owns.
 */
export type AgentStage =
  | "survey"
  | "outline"
  | "scout"
  | "merge"
  | "frontier"
  | "generation"
  | "categorize"
  | "ask"
  | "other";

/**
 * Telemetry-only labels attributing an invocation to a pipeline stage
 * (COD-106). Never alters the request or the prompt — decorators carry it
 * through to metering sinks so cost can be broken down by stage and unit
 * (e.g. `{ stage: "scout", unit: "area:auth" }`). Values must be bounded
 * identifiers, never prompt or source content.
 */
export type AgentAttribution = {
  stage: AgentStage;
  unit?: string;
  /**
   * This invocation belongs to a speculative lane (ADR-0036). The lane marks
   * its own invokes rather than being metered through a second wrapper, so
   * hidden cost stays separable from foreground cost while both draw on one
   * capacity pool and report through one sink.
   */
  speculative?: boolean;
};

/**
 * One OpenAI-style function definition an API adapter declares to its
 * provider. Kept structural (no provider SDK types) so toolsets can be
 * authored anywhere and injected through the port.
 */
export type AgentToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

/**
 * A caller-supplied replacement toolset for one invocation (ADR-0052).
 *
 * When present, the invocation's tools are *these operations, not the
 * repository*: API adapters declare `definitions` and route calls through
 * `execute` instead of constructing the repository-tool executor; CLI
 * adapters attach the same operations over MCP when `cli` is provided and
 * the catalog entry supports attachment (claude today) — a hard tool
 * allowlist, unlike the advisory repository-access preamble. A CLI entry
 * with no attachment support ignores `cli`; the caller decides its own
 * degraded shape (Ask pre-retrieves passages instead).
 *
 * `repositoryAccess` is not consulted when a toolset is present — the
 * toolset *is* the access decision, and Ask's contains no source reads.
 */
export type AgentToolset = {
  definitions: readonly AgentToolDefinition[];
  /** Executes one call; returns the tool-result text an adapter relays. */
  execute(name: string, rawArguments: string): Promise<string>;
  /** API-adapter system instruction while this toolset is active. */
  systemInstruction?: string;
  /**
   * The bounded trace record of one call (COD-209), from the toolset that
   * knows its own result shape. Omitted ⇒ adapters record only whether the
   * result reported `ok`.
   */
  observe?(name: string, rawArguments: string, content: string): AgentToolObservation;
  /** CLI attachment realizing the same operations over a stdio MCP server. */
  cli?: {
    /** Absolute path to a server-authored MCP config JSON. */
    mcpConfigPath: string;
    /** Fully-qualified tool names the CLI may call — nothing else. */
    allowedTools: readonly string[];
  };
};

export type AgentInvokeOptions = {
  /** Host timings; internal reasoning and decoding remain unobservable. */
  onTiming?: (event: { stage: "queue" | "agent-execution"; durationMs: number }) => void;
  /** Working directory for the run. Defaults to process.cwd(). */
  cwd?: string;
  /** SIGTERMs the underlying child when it fires; the run resolves via its code. */
  signal?: AbortSignal;
  /** Called with each stdout chunk as it arrives (live progress UIs). */
  onChunk?: (chunk: string) => void;
  /** Repository access for this invocation. Omitted ⇒ `full` (see
   * {@link RepositoryAccessPolicy} for the default rationale and the CLI
   * enforcement limitation). */
  repositoryAccess?: RepositoryAccessPolicy;
  /** Replacement toolset for this invocation (ADR-0052); see {@link AgentToolset}. */
  toolset?: AgentToolset;
  /** Cost-attribution labels for metering sinks (COD-106). */
  attribution?: AgentAttribution;
  /**
   * Receives the invocation's orchestration as it happens (COD-209): each
   * provider round, retry and tool call. Only adapters that run their own loop
   * emit anything; a CLI cannot see its agent's rounds, and emits nothing
   * rather than a fabricated sequence. A throwing receiver is ignored.
   */
  onTraceEvent?: (event: AgentTraceEvent) => void;
};

/**
 * What a tool call came to, in a bounded vocabulary (COD-209). `rejected` is
 * a path outside the invocation's file universe; the budget and output
 * outcomes are the repository tools' own limits. `not-found` is a well-formed
 * request for something that does not exist (a Page, a symbol), established by
 * a search that covered everything it was asked to; `incomplete` is the same
 * empty answer from a search a bound or an unreadable file cut short, so the
 * absence is not established. `unsupported` is a request the tool cannot
 * answer precisely for this input, such as a symbol in a language with no
 * grammar (COD-211).
 */
export type AgentToolOutcome =
  | "ok"
  | "rejected"
  | "invalid-arguments"
  | "not-found"
  | "incomplete"
  | "unsupported"
  | "output-limit"
  | "budget-exhausted"
  | "unknown-tool"
  | "error";

/**
 * One tool call's trace record. Never the call's arguments or its result
 * text: a search query or a model-invented path is free text, and a result is
 * source content. `read` holds only paths the tool itself resolved inside the
 * invocation's file universe, which is what read-path retrieval scores.
 */
export type AgentToolObservation = {
  outcome: AgentToolOutcome;
  /** The result reported itself partial: a listing or search past its limit. */
  truncated?: boolean;
  /** How many items the result held: files listed, matches returned. */
  items?: number;
  /** Repository files the call read, repo-relative posix, with the line window read. */
  read?: { path: string; lines: [number, number] }[];
};

/**
 * A provider condition that another attempt can clear (COD-213). The one
 * vocabulary both retry layers share: an API adapter retries a round on these,
 * and when one outlasts those retries it reports it as
 * {@link AgentInvocationTelemetry.transientCause}, which is what the pipeline's
 * own single retry reads (`isTransientAgentFailure`). Anything else is final.
 *
 * - `rate-limit`: HTTP 429.
 * - `unavailable`: HTTP 500 or 503.
 * - `network`: the request never got a response.
 * - `capacity`: a 200 whose finish reason says the provider lacked capacity.
 * - `malformed-body`: a 200 whose body could not be read as JSON — a truncated
 *   or corrupted transfer. The round may already have been billed, but
 *   repeating one round costs a bounded fraction of the invocation that ending
 *   here would throw away; the COD-205 baseline lost two flow trials, 913 s and
 *   980 s of work, to exactly this.
 */
export type AgentTransientCause =
  | "rate-limit"
  | "unavailable"
  | "network"
  | "capacity"
  | "malformed-body";

/**
 * One step of an invocation's orchestration (COD-209), as an API adapter's
 * loop observes it. Counts, timings and bounded categories only, like
 * {@link AgentInvocationTelemetry}, which still carries the totals and the
 * terminal reason.
 */
export type AgentTraceEvent =
  | {
      kind: "round";
      /** 1-based provider round. */
      round: number;
      /** Request to parsed response, retries included. */
      latencyMs: number;
      /** What the round ended with: more tool calls, the answer, or neither. */
      finish: "tool-calls" | "answer" | "other";
      toolCalls: number;
      /** This round's provider usage; absent when the response carried none. */
      usage?: AgentUsage;
    }
  | {
      kind: "retry";
      round: number;
      /** 1-based attempt that failed and is being retried. */
      attempt: number;
      cause: AgentTransientCause;
    }
  | {
      kind: "tool";
      round: number;
      /** The tool's declared name, or `other` for one the toolset does not define. */
      tool: string;
      observation: AgentToolObservation;
      resultChars: number;
      latencyMs: number;
    };

/**
 * Why an invocation ended — a small bounded vocabulary that is safe to
 * persist and display (COD-106). Never raw provider text: provider error
 * detail stays in `stderr`, which telemetry must not persist.
 */
export type AgentTerminalReason =
  | "completed"
  | "cancelled"
  | "error"
  | "provider-error"
  | "network-error"
  | "malformed-response"
  | "output-limit"
  | "content-filter"
  | "provider-capacity"
  | "no-final-answer"
  | "tool-budget-exhausted"
  | "policy-violation"
  | "tool-error";

/**
 * Per-invocation observability an adapter can attach to its result (COD-106).
 * Counts and sizes only — no prompts, tool arguments, tool results, source
 * content, or credentials ever appear here.
 *
 * Optional fields are **absent when unobservable**, and adapters must not
 * fabricate them: a CLI adapter cannot see its agent's internal rounds or
 * tool use, so it reports only `transport` and `terminalReason`. The API
 * adapter reports everything.
 */
export type AgentInvocationTelemetry = {
  queueMs?: number;
  executionMs?: number;
  transport: "api" | "cli";
  terminalReason: AgentTerminalReason;
  /** Provider request rounds actually initiated. Absent = unobservable. */
  apiRounds?: number;
  /** Repository tool calls by tool name (unknown names bucket as "other"). */
  toolCalls?: Record<string, number>;
  /** Transient retry attempts beyond each round's first request. */
  retries?: number;
  /**
   * Set when the invocation ended because a transient condition outlasted the
   * adapter's own retries (COD-213). An API adapter's verdict on transience is
   * this field, never its prose. Absent for CLI transports, whose failures are
   * still read from their text.
   */
  transientCause?: AgentTransientCause;
  /** Size evidence only, in characters — never the content itself. */
  requestChars?: number;
  responseChars?: number;
  toolResultChars?: number;
};

/**
 * The advisory prompt preamble a CLI adapter prepends under a `none`/`scoped`
 * policy — the strongest restriction the fixed-argv CLI transport supports
 * (see {@link RepositoryAccessPolicy}). Returns null for `full`/omitted, so
 * existing prompts are byte-identical when no policy is chosen.
 */
export function repositoryAccessPreamble(
  policy: RepositoryAccessPolicy | undefined,
): string | null {
  if (!policy || policy.mode === "full") return null;
  if (policy.mode === "none") {
    return [
      "Repository access policy: none.",
      "The prompt below is self-contained. Do not read repository files, run tools, or explore the codebase; answer only from the prompt content.",
    ].join("\n");
  }
  const paths = policy.paths.length
    ? policy.paths.map((p) => `- ${p}`).join("\n")
    : "- (none)";
  return [
    "Repository access policy: scoped.",
    "Only consult these repository paths (and files under them):",
    paths,
    "Do not read repository files outside this list.",
  ].join("\n");
}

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

export type AgentResult = CollectResult & {
  usage?: AgentUsage;
  /** Per-invocation observability (COD-106). Absent from legacy/fake results. */
  invocation?: AgentInvocationTelemetry;
};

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
  /**
   * How an injected {@link AgentToolset} reaches this agent, or null when it
   * cannot: `"api"` — declared as provider function definitions and executed
   * in-process; `"mcp"` — attached over a stdio MCP config with a hard tool
   * allowlist. Null (codex today) means a toolset invocation would silently
   * run without tools — callers pick their degraded shape instead (ADR-0052).
   */
  readonly toolChannel: "api" | "mcp" | null;
  /**
   * The native runtime's limits when it drives this Agent (COD-206, ADR-0066);
   * absent for a CLI Agent, whose loop is not CodeWiki's. A wrapper forwards
   * it with {@link agentIdentity} so a benchmark can still record it.
   */
  readonly runtimePolicy?: Readonly<NativeRuntimePolicy>;
  invoke(prompt: string, opts?: AgentInvokeOptions): Promise<AgentResult>;
}

/**
 * The one way to wrap an Agent: the wrapper keeps `agent`'s identity whole
 * ({@link agentIdentity}) and replaces only `invoke`. Every decorator — metering,
 * capacity, budgets, timing, lane marks — goes through this, so a new Agent
 * field reaches the outermost wrapper whichever order they were stacked in.
 */
export function decorateAgent(
  agent: Agent,
  invoke: (prompt: string, opts?: AgentInvokeOptions) => Promise<AgentResult>,
): Agent {
  return { ...agentIdentity(agent), invoke };
}

/** Everything about an Agent but its `invoke`, for a wrapper to copy whole. */
export function agentIdentity(agent: Agent): Omit<Agent, "invoke"> {
  return {
    id: agent.id,
    version: agent.version,
    model: agent.model,
    effort: agent.effort,
    toolChannel: agent.toolChannel,
    ...(agent.runtimePolicy ? { runtimePolicy: agent.runtimePolicy } : {}),
  };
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

/** A scripted response: a full result, or a bare string (⇒ `{ stdout, code 0 }`). */
export type FakeResponse = string | Partial<AgentResult>;

export type FakeAgentSpec = {
  id?: string;
  version?: string | null;
  /** Tool-channel capability to report; defaults to "api" so toolset callers
   * exercise their full path under the fake. */
  toolChannel?: "api" | "mcp" | null;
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
    ...(r.invocation ? { invocation: r.invocation } : {}),
  };
}

/**
 * Test adapter for the Agent port — no process, no PATH. Streams `stdout` to
 * `onChunk` (so progress consumers behave as with the real CLI) and honours an
 * aborted signal by reporting {@link CANCELLED_EXIT_CODE}, matching how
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
    toolChannel: spec.toolChannel === undefined ? "api" : spec.toolChannel,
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
      // pattern) is observed before we map the abort to the cancel code.
      if (result.stdout && opts.onChunk) opts.onChunk(result.stdout);
      if (opts.signal?.aborted) {
        return { stdout: result.stdout, stderr: result.stderr, code: CANCELLED_EXIT_CODE };
      }
      return result;
    },
  };
}
