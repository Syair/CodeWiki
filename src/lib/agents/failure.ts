/**
 * Reading a failed Agent invocation: what to *report*, and whether to *retry*.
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

import type { AgentInvocationTelemetry } from "./agent";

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
 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\bapi error:\s*(?:408|409|425|429|5\d\d)\b/i,
  /\b(?:overloaded_error|rate_limit_error|api_error|server_error|service_unavailable)\b/,
  /\b(?:http|status)(?:\s*code)?\s*[:=]?\s*(?:408|429|500|502|503|504|529)\b/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/,
  /\bsocket hang up\b/i,
  /\btoo many requests\b/i,
  /\b(?:service|server) (?:is )?(?:temporarily )?unavailable\b/i,
  /\brequest tim(?:ed out|eout)\b/i,
  // Codex CLI's refusal when the chosen model has no free capacity. Anchored to
  // its own `ERROR:` line: Codex echoes the whole prompt on stderr, and a Page
  // about capacity must not look like a refused invocation.
  /^ERROR: Selected model is at capacity\b/m,
];

/** CLI diagnostic lines (`ERROR: …`) — Codex prints these after a long banner and the echoed prompt. */
const ERROR_LINE = /^ERROR: .+$/gm;

/** Exit code the CLI adapter reports for our own SIGTERM (128 + 15). */
const CANCELLED_EXIT_CODE = 143;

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
 * A clean exit is never transient, and neither is a cancellation — `code === 143`
 * is our own SIGTERM, and `code === null` means some signal killed the child
 * before it could exit, which retrying would only repeat.
 *
 * An API adapter reports its verdict structurally (COD-213): an invocation
 * that ended on an `AgentTransientCause` its own retries could not clear
 * carries `transientCause`, and that field alone decides. Its stderr is
 * CodeWiki's curated English, which none of the CLI patterns were written for,
 * so reading it as prose would make this layer silently inert for the API
 * transport.
 */
export function isTransientAgentFailure(res: {
  stdout?: string;
  stderr?: string;
  code: number | null;
  invocation?: Pick<AgentInvocationTelemetry, "transport" | "transientCause">;
}): boolean {
  if (res.code === 0 || res.code === null || res.code === CANCELLED_EXIT_CODE) {
    return false;
  }
  if (res.invocation?.transport === "api") return res.invocation.transientCause !== undefined;
  const haystack = `${res.stderr ?? ""}\n${clampTail(res.stdout ?? "", TRANSIENT_PROBE_CHARS)}`;
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(haystack));
}

/**
 * Pause before the single transient retry (ADR-0007, amended 2026-09-23).
 * Provider capacity clears in seconds, not milliseconds. Shared by every lane
 * that retries a busy provider once — Page generation and Page refresh — so
 * the two cannot drift into different notions of "come back later".
 */
export const TRANSIENT_RETRY_DELAY_MS = 10_000;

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
