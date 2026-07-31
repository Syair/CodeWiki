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
 * The flat-outline pass in `outline-run.ts` runs a fourth copy of this loop; it
 * additionally patches live polling state each attempt. It can adopt this helper
 * via `onAttempt`, but is deliberately left out of COD-46's scope (it is the
 * pre-bootstrap path ADR-0022 is phasing out).
 */

import type { ZodType } from "zod";
import type { Agent, AgentAttribution, RepositoryAccessPolicy } from "@/lib/agents";

export type AgentJsonOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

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
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
  /** Repository access for every attempt (COD-105). Omitted ⇒ `full`. */
  repositoryAccess?: RepositoryAccessPolicy;
  /** Cost-attribution labels forwarded to metering sinks (COD-106). */
  attribution?: AgentAttribution;
  signal?: AbortSignal;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
  /** Called at the start of each attempt with the prior attempt's errors. */
  onAttempt?: (attempt: number, validationErrors: string[]) => void;
  /** Called when validation forces another paid Agent attempt. */
  onValidationRetry?: (validationErrors: string[]) => void;
};

/**
 * Run the agent-backed validate/retry loop. Non-zero exit fails immediately (a
 * crashed agent won't fix itself by retrying); extraction / parse / schema /
 * transform failures retry with the errors folded into the next prompt; an
 * aborted signal short-circuits to "Cancelled".
 */
export async function generateValidatedJson<S, T>(
  input: GenerateValidatedJsonInput<S, T>,
): Promise<AgentJsonOutcome<T>> {
  const maxAttempts = input.maxAttempts ?? 2;
  let errors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) input.onValidationRetry?.(errors);
    input.onAttempt?.(attempt, errors);
    const prompt = input.buildPrompt(errors);
    const res = await input.agent.invoke(prompt, {
      cwd: input.cwd,
      signal: input.signal,
      onChunk: input.onChunk,
      ...(input.repositoryAccess ? { repositoryAccess: input.repositoryAccess } : {}),
      ...(input.attribution ? { attribution: input.attribution } : {}),
    });
    if (input.signal?.aborted) return { ok: false, error: "Cancelled" };
    if (res.code !== 0) {
      return {
        ok: false,
        error: `${input.label} agent exited with code ${res.code}${res.stderr ? `: ${res.stderr.trim()}` : ""}`,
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
  };
}
