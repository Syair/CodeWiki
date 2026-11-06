/**
 * Reading a failed Agent invocation: what to *report*, and whether to *retry*
 * — and the one transient retry every lane runs on that reading.
 *
 * A CLI Agent writes diagnostics wherever it likes, and the two questions have
 * different answers on the same evidence.
 *
 * **Reporting.** Claude Code prints a transport failure to *stdout* and exits 1
 * with an empty stderr, so a caller that reports only `stderr` reduces a real,
 * actionable provider error ("API Error: 529 Overloaded") to a bare exit code —
 * a run that fails for a nameable reason then looks like it failed for none.
 * {@link agentFailureDetail} is the one place that picks the stream carrying the
 * message.
 *
 * **Retrying.** A non-zero exit is normally final, on the sound principle that a
 * crashed agent will not fix itself by being asked again. A provider 529/429 or
 * a dropped socket is not a crashed agent — it is a busy or unreachable
 * provider, and it is exactly the case another attempt fixes.
 * {@link isTransientAgentFailure} draws that line, deliberately narrowly: only
 * failures whose *own* text says "come back later".
 *
 * Both read a bounded tail of stdout rather than all of it, and every transient
 * pattern requires error framing — a status line, a provider error token, a
 * syscall errno. The agent's product is on stdout too, so a Page documenting
 * rate limiting must never be mistaken for a rate-limited invocation.
 */

import type { AgentInvocationTelemetry, AgentResult, AgentTransientCause } from "./agent";
import { CANCELLED_EXIT_CODE, cancelledResult, isCancellation } from "./cancellation";

/** Reported detail is a diagnostic, not a payload — keep it loggable. */
export const AGENT_FAILURE_DETAIL_CHARS = 400;

/**
 * How much of stdout's tail the transient probe reads. A CLI that fails on
 * transport prints little else, so the window is small on purpose: widening it
 * buys nothing and starts matching the agent's own prose.
 */
const TRANSIENT_PROBE_CHARS = 600;

/**
 * Failures whose text names a busy/unreachable provider or a transport fault.
 * Each pattern requires framing (an `API Error:` line, a provider error token,
 * an errno) rather than a bare word, so ordinary agent prose cannot match.
 *
 * Deliberately absent: an exhausted subscription quota ("usage limit reached").
 * It is a real, reportable failure, but it clears on a schedule rather than in
 * seconds — retrying it inside one run only burns the run's remaining time.
 *
 * Each pattern also names the {@link AgentTransientCause} it reads as, so a
 * CLI failure speaks the API adapters' vocabulary (Ask routing, COD-208,
 * tells an overloaded provider from a broken transport). The first match
 * wins, and the busy-provider patterns come first. A status without a cause
 * of its own (409, 425) reads as the nearest, `unavailable`.
 */
const TRANSIENT_PATTERNS: readonly (readonly [RegExp, AgentTransientCause])[] = [
  [/\bapi error:\s*429\b/i, "rate-limit"],
  [/\bapi error:\s*529\b/i, "capacity"],
  [/\brate_limit_error\b/, "rate-limit"],
  [/\boverloaded_error\b/, "capacity"],
  [/\b(?:http|status)(?:\s*code)?\s*[:=]?\s*429\b/i, "rate-limit"],
  [/\b(?:http|status)(?:\s*code)?\s*[:=]?\s*529\b/i, "capacity"],
  [/\btoo many requests\b/i, "rate-limit"],
  // Codex CLI's refusal when the chosen model has no free capacity. Anchored to
  // its own `ERROR:` line: Codex echoes the whole prompt on stderr, and a Page
  // about capacity must not look like a refused invocation.
  [/^ERROR: Selected model is at capacity\b/m, "capacity"],
  [/\bapi error:\s*408\b/i, "network"],
  [/\bapi error:\s*(?:409|425|5\d\d)\b/i, "unavailable"],
  [/\b(?:api_error|server_error|service_unavailable)\b/, "unavailable"],
  [/\b(?:http|status)(?:\s*code)?\s*[:=]?\s*408\b/i, "network"],
  [/\b(?:http|status)(?:\s*code)?\s*[:=]?\s*(?:500|502|503|504)\b/i, "unavailable"],
  [/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/, "network"],
  [/\bsocket hang up\b/i, "network"],
  [/\b(?:service|server) (?:is )?(?:temporarily )?unavailable\b/i, "unavailable"],
  [/\brequest tim(?:ed out|eout)\b/i, "network"],
];

/** CLI diagnostic lines (`ERROR: …`) — Codex prints these after a long banner and the echoed prompt. */
const ERROR_LINE = /^ERROR: .+$/gm;

function clampHead(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars)}…` : text;
}

function clampTail(text: string, chars: number): string {
  return text.length > chars ? `…${text.slice(-chars)}` : text;
}

/**
 * The best available human-readable reason a non-zero-exit invocation failed,
 * or null when the process said nothing at all.
 *
 * Explicit `ERROR:` lines win: Codex opens stderr with a version/config banner
 * and the echoed prompt, so its head is never the reason. Otherwise stderr wins
 * when it has content — that is where a well-behaved CLI puts diagnostics, and
 * `collectAgentOutput` already keeps its *head*, which is where the first error
 * appears. stdout is the fallback, read from the *tail*: it carries the agent's
 * product first and its dying words last.
 */
export function agentFailureDetail(res: {
  stdout?: string;
  stderr?: string;
}): string | null {
  const stderr = (res.stderr ?? "").trim();
  const errors = [...new Set(stderr.match(ERROR_LINE) ?? [])];
  if (errors.length > 0) return clampHead(errors.join("\n"), AGENT_FAILURE_DETAIL_CHARS);
  if (stderr) return clampHead(stderr, AGENT_FAILURE_DETAIL_CHARS);
  const stdout = (res.stdout ?? "").trim();
  if (!stdout) return null;
  return clampTail(stdout, AGENT_FAILURE_DETAIL_CHARS);
}

/**
 * True when this failure is worth another attempt: the provider was busy or the
 * transport broke, rather than the agent itself failing.
 *
 * A clean exit is never transient, and neither is a cancellation — the cancel
 * exit code is our own SIGTERM, and `code === null` means some signal killed the child
 * before it could exit, which retrying would only repeat.
 *
 * An API adapter reports its verdict structurally (COD-213): an invocation
 * that ended on an `AgentTransientCause` its own retries could not clear
 * carries `transientCause`, and that field alone decides. Its stderr is
 * CodeWiki's curated English, which none of the CLI patterns were written for,
 * so reading it as prose would make this layer silently inert for the API
 * transport.
 */
export function isTransientAgentFailure(res: TransientProbe): boolean {
  return transientAgentCause(res) !== null;
}

type TransientProbe = {
  stdout?: string;
  stderr?: string;
  code: number | null;
  invocation?: Pick<AgentInvocationTelemetry, "transport" | "transientCause">;
};

/**
 * Which transient condition this failure is, or null when it is not one
 * ({@link isTransientAgentFailure} is exactly "not null"). An API invocation
 * names its own; a CLI failure's is read from its text.
 */
export function transientAgentCause(res: TransientProbe): AgentTransientCause | null {
  if (res.code === 0 || res.code === null || res.code === CANCELLED_EXIT_CODE) {
    return null;
  }
  if (res.invocation?.transport === "api") return res.invocation.transientCause ?? null;
  const haystack = `${res.stderr ?? ""}\n${clampTail(res.stdout ?? "", TRANSIENT_PROBE_CHARS)}`;
  return TRANSIENT_PATTERNS.find(([pattern]) => pattern.test(haystack))?.[1] ?? null;
}

/**
 * How a failed invocation is reported: the Agent's label, its exit code and
 * the reason {@link agentFailureDetail} picked, in one wording for every lane.
 */
export function agentExitMessage(
  label: string,
  res: { stdout?: string; stderr?: string; code: number | null },
): string {
  const detail = agentFailureDetail(res);
  return `${label} exited with code ${String(res.code)}${detail ? `: ${detail}` : ""}`;
}

/**
 * Pause before the single transient retry (ADR-0007, amended 2026-09-23).
 * Provider capacity clears in seconds, not milliseconds.
 */
export const TRANSIENT_RETRY_DELAY_MS = 10_000;

export type TransientRetryOptions = {
  signal?: AbortSignal;
  /**
   * ADR-0007's one retry, or none for a caller whose own fallback is the
   * second attempt (Ask routing, ADR-0069). Never more. Default 1.
   */
  retries?: 0 | 1;
  /** Pause before the retry. Default {@link TRANSIENT_RETRY_DELAY_MS}. */
  delayMs?: number;
  /** Called before the pause, so a progress UI can say why it waits. */
  onRetry?: (info: {
    delayMs: number;
    /** The provider's own words, when it gave any. */
    detail: string | null;
  }) => void;
  /** Waits out the pause; injected so a caller can time it or a test skip it. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * One Agent call under ADR-0007's transient rule, the only one every lane
 * uses: a failure {@link isTransientAgentFailure} accepts gets exactly one
 * more attempt with the same prompt after a pause; anything else is final, so
 * a crashed Agent is never asked twice. The native runtime's per-round
 * retries sit below this and do not count against it.
 *
 * A call that throws a cancellation, or throws once the run is cancelled (an
 * abort while still queued for capacity), and a pause the run's cancel cuts
 * short both return {@link cancelledResult}: a cancelled run maps the same way
 * whether or not its call had started.
 */
export async function invokeWithTransientRetry(
  invoke: () => Promise<AgentResult>,
  options: TransientRetryOptions = {},
): Promise<AgentResult> {
  const { signal } = options;
  const attempt = async (): Promise<AgentResult> => {
    try {
      return await invoke();
    } catch (error) {
      if (isCancellation(error, signal)) return cancelledResult();
      throw error;
    }
  };
  const first = await attempt();
  if (options.retries === 0 || signal?.aborted || !isTransientAgentFailure(first)) return first;
  const delayMs = options.delayMs ?? TRANSIENT_RETRY_DELAY_MS;
  options.onRetry?.({ delayMs, detail: agentFailureDetail(first) });
  await (options.sleep ?? sleepUnlessAborted)(delayMs, signal);
  if (signal?.aborted) return cancelledResult();
  return attempt();
}

/** Wait out a retry pause, returning early the moment the run is cancelled. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
