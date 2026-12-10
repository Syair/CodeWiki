/**
 * Shared agent → JSON → validate → retry loop (COD-46).
 *
 * Several generation passes run the same loop: build a prompt, invoke the
 * Agent, pull a JSON block out of stdout, parse + schema-check it, run a domain
 * validation, and on any failure retry with the errors fed back into the next
 * prompt. This module is that loop, written once, reading the response back
 * with the fenced-JSON contract its prompts state (`output-contract.ts`). The
 * per-pass specifics — which prompt, which top-level key, which schema, how to
 * validate and shape the result — are injected, so callers (Round-1 area
 * naming, Round-2 area detail) stay thin.
 *
 * Built on the `Agent` port (COD-42): the only I/O is `agent.invoke`, so the
 * whole loop is testable through a fake agent with no CLI on PATH.
 *
 * The flat-outline pass in `outline-run.ts` runs on this loop too: it patches
 * live polling state from `onAttempt`/`onValidationRetry` and reads the
 * exhausted attempt's `errors` off the outcome to keep its own failure wording.
 *
 * Every attempt also offers the Agent the schema it is validated against,
 * so a CLI with a structured-output flag enforces the shape
 * itself. That only saves retries: the prompt contract, the extraction, Zod
 * and the domain transform below run the same either way.
 */

import type { ZodType } from "zod";
import type { RequestBudgetStop, RequestLedger } from "./runtime/request-budget";
import { CANCELLED_MESSAGE, isCancellation } from "./cancellation";
import { extractJson } from "./output-contract";
import { answerSchemaOf } from "./structured-output";
import { agentExitMessage, invokeWithTransientRetry, type TransientRetryOptions } from "./failure";
import { type Agent, type AgentAttribution, type AgentToolset, type RepositoryAccessPolicy } from "./agent";

export type AgentJsonOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: string;
      budgetStop?: RequestBudgetStop;
      /**
       * The last attempt's validation errors — present only when the loop spent
       * its whole attempt budget, so a caller can tell "the agent kept answering
       * badly" from a cancellation or a crashed agent and word its own failure
       * accordingly. Absent on every other failure.
       */
      errors?: string[];
    };

/**
 * Domain step over schema-valid data: return the finished value, or a list of
 * validation errors to feed back into the next prompt attempt.
 */
type Transform<S, T> = (data: S) => { value: T } | { errors: string[] };

type GenerateValidatedJsonInput<S, T> = {
  agent: Agent;
  /** Human label for error messages, e.g. "Naming" → "Naming agent exited…". */
  label: string;
  /** Build the prompt; `validationErrors` is empty on the first attempt. */
  buildPrompt: (validationErrors: string[]) => string;
  /**
   * The key the answer's object must carry: it picks the payload when the
   * Agent emitted several fences ({@link extractJson}).
   */
  requiredKey: string;
  /**
   * Called when an attempt answered, before its JSON is read: where a pass
   * stops proposing and starts validating, for a progress UI.
   */
  onValidating?: () => void;
  /** Schema the extracted JSON must satisfy. */
  schema: ZodType<S>;
  /** Domain validation + shaping over schema-valid data. */
  transform: Transform<S, T>;
  /** Attempts before giving up. Default 2. */
  maxAttempts?: number;
  /** Pause before the transient retry. Default `TRANSIENT_RETRY_DELAY_MS`. */
  transientRetryDelayMs?: number;
  /** Injected so tests don't sit out the pause. */
  sleep?: TransientRetryOptions["sleep"];
  /** The repository root for the agent run (see AgentInvokeOptions.cwd). */
  cwd: string;
  /** Repository access for every attempt (COD-105). Omitted ⇒ `full`. */
  repositoryAccess?: RepositoryAccessPolicy;
  /** Replacement toolset for every attempt — forwarded like the
   * access policy so a validation retry cannot change what the agent may call. */
  toolset?: AgentToolset;
  requestLedger?: RequestLedger;
  /** Cost-attribution labels forwarded to metering sinks (COD-106). */
  attribution?: AgentAttribution;
  signal?: AbortSignal;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
  /** Called at the start of each attempt with the prior attempt's errors. */
  onAttempt?: (attempt: number, validationErrors: string[]) => void;
  /** Called when validation forces another paid Agent attempt. */
  onValidationRetry?: (validationErrors: string[]) => void;
  /** Called before the transient pause, so a progress UI can say why it waits. */
  onTransientRetry?: TransientRetryOptions["onRetry"];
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
 * gets the one transient retry before being reported (see
 * `invokeWithTransientRetry`). The reported message carries the agent's own
 * words from whichever stream it used — CLI agents print API errors to stdout
 * and exit 1 with an empty stderr, so reporting stderr alone said only
 * "exited with code 1".
 */
export async function generateValidatedJson<S, T>(
  input: GenerateValidatedJsonInput<S, T>,
): Promise<AgentJsonOutcome<T>> {
  const maxAttempts = input.maxAttempts ?? 2;
  let errors: string[] = [];
  // The same schema the answer is validated against, offered to the Agent so
  // a CLI that can enforce it does. Zod stays the authority.
  const outputSchema = answerSchemaOf(input.schema);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) input.onValidationRetry?.(errors);
    input.onAttempt?.(attempt, errors);
    const prompt = input.buildPrompt(errors);
    const invoke = () =>
      input.agent.invoke(prompt, {
        cwd: input.cwd,
        signal: input.signal,
        onChunk: input.onChunk,
        ...(input.repositoryAccess ? { repositoryAccess: input.repositoryAccess } : {}),
        ...(input.toolset ? { toolset: input.toolset } : {}),
        ...(input.requestLedger ? { requestLedger: input.requestLedger } : {}),
        ...(input.attribution ? { attribution: input.attribution } : {}),
        ...(outputSchema ? { outputSchema } : {}),
      });

    // The transient retry repeats the *same* prompt and doesn't advance
    // `attempt`: nothing about the request was wrong, so nothing changes.
    const res = await invokeWithTransientRetry(invoke, {
      signal: input.signal,
      delayMs: input.transientRetryDelayMs,
      onRetry: input.onTransientRetry,
      sleep: input.sleep,
    });

    if (isCancellation(res, input.signal)) {
      return { ok: false, error: CANCELLED_MESSAGE };
    }
    if (res.code !== 0) {
      const budgetStop = res.invocation?.budgetStop;
      return { ok: false, error: agentExitMessage(`${input.label} agent`, res), ...(budgetStop && { budgetStop }) };
    }

    input.onValidating?.();
    // A natively enforced answer is bare JSON, which the extractor's raw
    // path reads as it stands: one reader serves both contracts.
    const json = extractJson(res.stdout, { requiredKey: input.requiredKey });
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
    errors,
  };
}
