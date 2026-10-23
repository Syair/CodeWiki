/**
 * Shared agent → JSON → validate → retry loop (COD-46).
 *
 * Several generation passes run the same loop: build a prompt, invoke the
 * Agent, pull a JSON block out of stdout, parse + schema-check it, run a domain
 * validation, and on any failure retry with the errors fed back into the next
 * prompt. This module is that loop, written once. The per-pass specifics — which
 * prompt, which extractor, which schema, how to validate and shape the result —
 * are injected, so callers (Round-1 area naming, Round-2 area detail) stay thin.
 *
 * Built on the `Agent` port (COD-42): the only I/O is `agent.invoke`, so the
 * whole loop is testable through a fake agent with no CLI on PATH.
 *
 * The flat-outline pass in `outline-run.ts` runs on this loop too: it patches
 * live polling state from `onAttempt`/`onValidationRetry` and reads the
 * exhausted attempt's `errors` off the outcome to keep its own failure wording.
 */

import type { ZodType } from "zod";
import { agentFailureDetail, isTransientAgentFailure, transientAgentCause } from "@/lib/agents/failure";
import { type Agent, type AgentAttribution, type AgentResult, type AgentTerminalReason, type AgentToolset, type AgentTransientCause, type RepositoryAccessPolicy } from "@/lib/agents/agent";

/** Transport retries before a busy provider is reported as a failure. */
const DEFAULT_TRANSIENT_RETRIES = 2;
/** First transient backoff; doubled per retry. */
const DEFAULT_TRANSIENT_BACKOFF_MS = 2_000;

/** Abortable wait — a cancelled run must not sit out a backoff. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type AgentJsonOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: string;
      /**
       * Why, in a bounded vocabulary: `cancelled`, `transient` (the provider
       * stayed busy or unreachable past the transient retries), `exit` (the
       * Agent failed otherwise) or `invalid` (every attempt answered badly).
       * A caller that falls back (Ask routing, COD-208) decides by it.
       */
      cause: AgentJsonFailureCause;
      /**
       * On a `transient` failure, which condition it was (rate limit,
       * overload, network, …), so a caller can tell a busy provider from a
       * broken transport. Absent on every other cause.
       */
      transientCause?: AgentTransientCause;
      /**
       * On a `transient` or `exit` failure, the invocation's own bounded
       * terminal reason when its adapter reported one (an API Agent always
       * does), such as `malformed-response`.
       */
      terminalReason?: AgentTerminalReason;
      /**
       * The last attempt's validation errors — present only when the loop spent
       * its whole attempt budget, so a caller can tell "the agent kept answering
       * badly" from a cancellation or a crashed agent and word its own failure
       * accordingly. Absent on every other failure.
       */
      errors?: string[];
    };

export type AgentJsonFailureCause = "cancelled" | "transient" | "exit" | "invalid";

/**
 * Domain step over schema-valid data: return the finished value, or a list of
 * validation errors to feed back into the next prompt attempt.
 */
export type Transform<S, T> = (data: S) => { value: T } | { errors: string[] };

export type GenerateValidatedJsonInput<S, T> = {
  agent: Agent;
  /** Human label for error messages, e.g. "Naming" → "Naming agent exited…". */
  label: string;
  /** Build the prompt; `validationErrors` is empty on the first attempt. */
  buildPrompt: (validationErrors: string[]) => string;
  /** Pull the JSON text out of the agent's stdout (null ⇒ retry). */
  extract: (stdout: string) => string | null;
  /** Schema the extracted JSON must satisfy. */
  schema: ZodType<S>;
  /** Domain validation + shaping over schema-valid data. */
  transform: Transform<S, T>;
  /** Attempts before giving up. Default 2. */
  maxAttempts?: number;
  /**
   * Retries for a *transient* transport failure — a provider 529/429, a dropped
   * socket — before it is reported. Held separately from `maxAttempts` on
   * purpose: a busy provider is not a bad answer, so it must not consume the
   * validation budget the next real attempt needs. Default 2.
   */
  maxTransientRetries?: number;
  /** First transient backoff in ms, doubled per retry. Default 2000. */
  transientBackoffMs?: number;
  /** Injected so tests don't sit out the backoff. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
  /** Repository access for every attempt (COD-105). Omitted ⇒ `full`. */
  repositoryAccess?: RepositoryAccessPolicy;
  /** Replacement toolset for every attempt (ADR-0052) — forwarded like the
   * access policy so a validation retry cannot change what the agent may call. */
  toolset?: AgentToolset;
  /** Cost-attribution labels forwarded to metering sinks (COD-106). */
  attribution?: AgentAttribution;
  signal?: AbortSignal;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
  /** Called at the start of each attempt with the prior attempt's errors. */
  onAttempt?: (attempt: number, validationErrors: string[]) => void;
  /** Called when validation forces another paid Agent attempt. */
  onValidationRetry?: (validationErrors: string[]) => void;
  /** Called before each transient backoff, so a progress UI can say why it waits. */
  onTransientRetry?: (info: {
    /** 1-based index of this transient retry within the current attempt. */
    retry: number;
    delayMs: number;
    /** The provider's own words, when it gave any. */
    detail: string | null;
  }) => void;
};

/**
 * Run the agent-backed validate/retry loop. Extraction / parse / schema /
 * transform failures retry with the errors folded into the next prompt; an
 * aborted signal short-circuits to "Cancelled".
 *
 * A non-zero exit still fails the pass — a crashed agent won't fix itself by
 * retrying — with one exception the exit code alone can't see: a provider that
 * answered "busy" (529/429) or a transport that broke. That is a *transient*
 * failure, it is the failure most likely to end an otherwise-good run, and it
 * gets its own bounded backoff before being reported (see
 * `isTransientAgentFailure`). The reported message carries the agent's own
 * words from whichever stream it used — CLI agents print API errors to stdout
 * and exit 1 with an empty stderr, so reporting stderr alone said only
 * "exited with code 1".
 */
export async function generateValidatedJson<S, T>(
  input: GenerateValidatedJsonInput<S, T>,
): Promise<AgentJsonOutcome<T>> {
  const maxAttempts = input.maxAttempts ?? 2;
  const maxTransientRetries = input.maxTransientRetries ?? DEFAULT_TRANSIENT_RETRIES;
  const backoffMs = input.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS;
  const sleep = input.sleep ?? defaultSleep;
  let errors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) input.onValidationRetry?.(errors);
    input.onAttempt?.(attempt, errors);
    const prompt = input.buildPrompt(errors);
    const invoke = (): Promise<AgentResult> =>
      input.agent.invoke(prompt, {
        cwd: input.cwd,
        signal: input.signal,
        onChunk: input.onChunk,
        ...(input.repositoryAccess ? { repositoryAccess: input.repositoryAccess } : {}),
        ...(input.toolset ? { toolset: input.toolset } : {}),
        ...(input.attribution ? { attribution: input.attribution } : {}),
      });

    let res = await invoke();
    // Transient retries repeat the *same* prompt and don't advance `attempt`:
    // nothing about the request was wrong, so nothing about it should change.
    for (let retry = 1; retry <= maxTransientRetries; retry++) {
      if (input.signal?.aborted || !isTransientAgentFailure(res)) break;
      const delayMs = backoffMs * 2 ** (retry - 1);
      input.onTransientRetry?.({ retry, delayMs, detail: agentFailureDetail(res) });
      await sleep(delayMs, input.signal);
      if (input.signal?.aborted) break;
      res = await invoke();
    }

    if (input.signal?.aborted) return { ok: false, error: "Cancelled", cause: "cancelled" };
    if (res.code !== 0) {
      const detail = agentFailureDetail(res);
      const transientCause = transientAgentCause(res);
      const terminalReason = res.invocation?.terminalReason;
      return {
        ok: false,
        error: `${input.label} agent exited with code ${res.code}${detail ? `: ${detail}` : ""}`,
        cause: transientCause ? "transient" : "exit",
        ...(transientCause ? { transientCause } : {}),
        ...(terminalReason ? { terminalReason } : {}),
      };
    }

    const json = input.extract(res.stdout);
    if (!json) {
      errors = ["Could not extract a JSON block from the agent output."];
      continue;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch (e) {
      errors = [`JSON failed to parse: ${e instanceof Error ? e.message : String(e)}`];
      continue;
    }
    const parsed = input.schema.safeParse(parsedJson);
    if (!parsed.success) {
      errors = parsed.error.issues.map(
        (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
      );
      continue;
    }
    const shaped = input.transform(parsed.data);
    if ("errors" in shaped) {
      errors = shaped.errors;
      continue;
    }
    return { ok: true, value: shaped.value };
  }

  return {
    ok: false,
    error: `${input.label} failed after ${maxAttempts} attempts${errors.length ? `: ${errors.join("; ")}` : ""}`,
    cause: "invalid",
    errors,
  };
}
