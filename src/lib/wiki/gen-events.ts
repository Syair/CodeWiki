/**
 * The GenEvent stream contract — both halves of the generation seam.
 *
 * `generatePage` (generate-page.ts) emits typed GenEvents; the
 * /api/generate/page route serializes them as SSE `data:` frames. This module
 * owns everything a consumer needs to speak that wire format, so the five
 * generation surfaces (the two modals, bulk regen, graph repair, expand)
 * stop hand-rolling it:
 *
 *   - the GenEvent/GenPhase types (generate-page.ts re-exports them, so the
 *     server pipeline and the MCP bundle keep their import surface)
 *   - `readGenEvents`: the SSE frame parser — buffering, `data:` prefix,
 *     malformed-frame tolerance
 *   - `runGeneration`: POST + stream + fold into one GenOutcome — the whole
 *     story for fire-and-observe consumers
 *   - `reduceGenEvent` over GenProgress: the pure progress state machine the
 *     modals render, with the shared phase vocabulary
 *
 * Deliberately React-free and framework-free: the parser and reducer are
 * unit-testable, and nothing here can leak into the MCP bundle beyond types.
 */

import { readActionResponse } from "@/lib/http/action-result";
import {
  preferredEffortForAgent,
  preferredModelForAgent,
  type AgentFeatureProfile,
} from "@/lib/agents/preferences";
import type { PageType, Provenance } from "@/lib/wiki/schema";
import type { RunAgentRef } from "@/lib/wiki/run-store";

import {
  isCheckoutRefusalCode,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "./checkout-refusal";
import { CHECKOUT_REMEDIES } from "./placement-summary";
import type { GenerationTiming } from "./generation-timing";

export type GenEvent =
  | ({ kind: "timing" } & GenerationTiming)
  | { kind: "start"; agentId: string; agentVersion?: string | null; agentModel?: string | null; agentEffort?: string | null; topic: string; type: PageType | null; cwd: string; generatedAtSha: string; overwriteSlug?: string }
  | { kind: "phase"; phase: GenPhase; code?: number | null }
  | { kind: "agent-stdout"; data: string }
  | { kind: "agent-stderr"; data: string }
  | { kind: "validation-error"; attempt: number; errors: string[] }
  | { kind: "cancelled" }
  | {
      kind: "done";
      slug: string;
      path: string;
      attempts: number;
      url: string;
      /** When auto-filed (ADR-0015), the parent it landed under. */
      autoFiledUnder?: { title: string; slug: string } | null;
    }
  | {
      kind: "error";
      phase: string;
      message?: string;
      errors?: string[];
      preserved_source?: string | null;
      /**
       * Why the checkout keeps a regeneration from landing (ADR-0059), under
       * phase `checkout`: the Checkout remedy, the values and its wording.
       */
      refusal?: CheckoutRemedyRefusal;
    };

export type GenPhase =
  | "spawning"
  | "agent-running"
  | "agent-exited"
  | "extracting"
  | "validating"
  | "writing";

/** One user-facing error string for an error event, derived the same way on
 * every surface: explicit message, else the errors list, else the phase. */
export function genErrorMessage(ev: Extract<GenEvent, { kind: "error" }>): string {
  return (
    ev.message ||
    (ev.errors && ev.errors.length > 0
      ? ev.errors.join("; ")
      : `Failed in phase ${ev.phase}`)
  );
}

/**
 * An error event's Checkout refusal, or null. Wire data is untrusted (JSON
 * off a stream), so only a refusal whose every field has its declared shape
 * is carried, and only those fields: a surface that branches on the code or
 * the remedy must never see one it cannot name, and a Missing-evidence
 * confirmation answers `readAt`, so a missing or non-numeric one drops the
 * whole refusal rather than reading as no read time.
 */
export function genEventRefusal(
  ev: Extract<GenEvent, { kind: "error" }>,
): CheckoutRemedyRefusal | null {
  const refusal: unknown = ev.refusal;
  if (typeof refusal !== "object" || refusal === null) return null;
  const { code, remedy, values, readAt, message } = refusal as Record<string, unknown>;
  if (typeof code !== "string" || !isCheckoutRefusalCode(code)) return null;
  if (!(typeof remedy === "string" && (CHECKOUT_REMEDIES as readonly string[]).includes(remedy))) {
    return null;
  }
  if (!Array.isArray(values) || !values.every((value) => typeof value === "string")) return null;
  if (readAt !== null && !(typeof readAt === "number" && Number.isFinite(readAt))) return null;
  if (typeof message !== "string") return null;
  return {
    code,
    remedy: remedy as CheckoutRemedyRefusal["remedy"],
    values: [...(values as string[])],
    readAt,
    message,
  };
}

/**
 * Parse a /api/generate/page response body into GenEvents. Frames are
 * `data: <json>` blocks separated by blank lines; partial frames are buffered
 * across chunks and malformed frames are skipped — one garbled write from the
 * agent must never kill the stream.
 */
export async function* readGenEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<GenEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const parse = (frame: string): GenEvent | null => {
    const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
    if (!line.trim()) return null;
    try {
      return JSON.parse(line) as GenEvent;
    } catch {
      return null;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const ev = parse(frame);
        if (ev) yield ev;
      }
    }
    // A well-formed stream ends on a frame boundary; still flush the tail so
    // a final frame without its trailing blank line isn't dropped.
    const tail = parse(buffer);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** The /api/generate/page POST body. */
export type GenRequest = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  /** Optional model-specific effort (validated server-side). */
  effort?: string;
  /** Browser preference profile used when model or effort is omitted. */
  profile?: AgentFeatureProfile;
  topic?: string;
  type?: PageType;
  /** Regen-in-place: overwrite this page; topic defaults to its title. */
  overwriteSlug?: string;
  /**
   * Format repair for a malformed page (requires `overwriteSlug`): the agent
   * gets the broken source back and fixes format only, preserving content.
   */
  reformat?: boolean;
  /** How the page was created (ADR-0014). The route defaults to "outline". */
  provenance?: Provenance;
  /** Forest parent's page id (ADR-0013) for selection/agent expansion. */
  parent?: string | null;
  cwd?: string;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), for a regeneration
   * only: re-sent exactly as a refused regeneration's `refusal` gave its
   * values and `readAt`. The route refuses one on a create.
   */
  confirmation?: MissingEvidenceConfirmation;
};

export type GenOutcome =
  | {
      ok: true;
      slug: string;
      url: string;
      attempts: number;
      autoFiledUnder: { title: string; slug: string } | null;
    }
  | {
      ok: false;
      cancelled: boolean;
      message: string;
      /** Set when Monotone capture refused a regeneration (ADR-0059). */
      refusal?: CheckoutRemedyRefusal;
    };

/** Freeze the selected feature profile into a request before a run starts. The
 * explicit empty string is meaningful: it locks this run to the CLI default
 * even if the header selection changes while a batch is in progress. */
export function resolveGenerationRequest(request: GenRequest): GenRequest {
  const profile = request.profile ?? "generation";
  const model =
    request.model !== undefined
      ? request.model
      : preferredModelForAgent(
          request.agentId,
          undefined,
          undefined,
          profile,
        );
  const effort =
    request.effort !== undefined
      ? request.effort
      : preferredEffortForAgent(
          request.agentId,
          model,
          undefined,
          undefined,
          profile,
        );
  return { ...request, model, effort };
}

/**
 * Run one generation to completion: POST the request, stream the events
 * (tapping `onEvent` for progress UIs), and fold the terminal event into a
 * single GenOutcome. HTTP failures, error events, cancellation (event or
 * AbortSignal), and a stream that dies mid-flight all come back as a
 * non-throwing `ok: false` — callers branch, never try/catch.
 */
export async function runGeneration(
  request: GenRequest,
  opts?: {
    signal?: AbortSignal;
    onEvent?: (ev: GenEvent) => void;
    /** Injectable for tests; defaults to the global fetch. */
    fetchImpl?: typeof fetch;
  },
): Promise<GenOutcome> {
  const doFetch = opts?.fetchImpl ?? fetch;
  try {
    // Picker-less generation surfaces inherit their feature profile.
    // An explicit request value still wins, including an empty string meaning
    // "use the CLI default".
    const effectiveRequest = resolveGenerationRequest(request);
    const res = await doFetch("/api/generate/page", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(effectiveRequest),
      signal: opts?.signal,
    });
    if (!res.ok) {
      // The route reports pre-stream failures as JSON `{ error }` (jsonError);
      // decode it the same way as every other mutation client so the user sees
      // the message, not a raw JSON blob.
      const result = await readActionResponse(res);
      return {
        ok: false,
        cancelled: false,
        message: result.ok ? `Request failed (${res.status})` : result.error,
      };
    }
    if (!res.body) {
      return { ok: false, cancelled: false, message: "Server returned no body" };
    }

    let outcome: GenOutcome | null = null;
    for await (const ev of readGenEvents(res.body)) {
      opts?.onEvent?.(ev);
      if (ev.kind === "done") {
        outcome = {
          ok: true,
          slug: ev.slug,
          url: ev.url,
          attempts: ev.attempts,
          autoFiledUnder: ev.autoFiledUnder ?? null,
        };
      } else if (ev.kind === "error") {
        const refusal = genEventRefusal(ev);
        outcome = {
          ok: false,
          cancelled: false,
          message: genErrorMessage(ev),
          ...(refusal ? { refusal } : {}),
        };
      } else if (ev.kind === "cancelled") {
        outcome = { ok: false, cancelled: true, message: "Cancelled" };
      }
    }
    return (
      outcome ?? {
        ok: false,
        cancelled: false,
        message: "Stream ended without a result",
      }
    );
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      return { ok: false, cancelled: true, message: "Cancelled" };
    }
    return {
      ok: false,
      cancelled: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The run phases plus the UI's resting states. */
export type GenUiPhase = "idle" | GenPhase | "done" | "error";

/** The one phase vocabulary every generation surface shows. */
export const GEN_PHASE_LABELS: Record<GenUiPhase, string> = {
  idle: "Idle",
  spawning: "Spawning agent…",
  "agent-running": "Agent is reading the codebase…",
  "agent-exited": "Agent finished, parsing output…",
  extracting: "Extracting MDX…",
  validating: "Validating components & frontmatter…",
  writing: "Writing page to disk…",
  done: "Done",
  error: "Error",
};

export type GenResultSummary = {
  slug: string;
  url: string;
  attempts: number;
  autoFiledUnder: { title: string; slug: string } | null;
};

/** Everything a progress UI renders about one run. */
export type GenProgress = {
  phase: GenUiPhase;
  /** Server-recorded identity of this run, unaffected by later global changes. */
  runAgent: RunAgentRef | null;
  stdout: string;
  validationErrors: string[];
  attempts: number;
  result: GenResultSummary | null;
  errorMessage: string | null;
  /**
   * The Checkout refusal that ended the run (ADR-0059), when Monotone capture
   * refused a regeneration; null otherwise.
   */
  refusal: CheckoutRemedyRefusal | null;
};

export const INITIAL_GEN_PROGRESS: GenProgress = {
  phase: "idle",
  runAgent: null,
  stdout: "",
  validationErrors: [],
  attempts: 1,
  result: null,
  errorMessage: null,
  refusal: null,
};

const RUN_PHASES: readonly GenPhase[] = [
  "spawning",
  "agent-running",
  "agent-exited",
  "extracting",
  "validating",
  "writing",
];

/**
 * Fold one GenEvent into the progress state — the state machine both modals
 * used to hand-roll. Pure; wire data is untrusted (JSON off a stream), so an
 * unknown phase or kind leaves the state unchanged rather than corrupting it.
 */
export function reduceGenEvent(p: GenProgress, ev: GenEvent): GenProgress {
  switch (ev.kind) {
    case "timing":
      return { ...p, stdout: p.stdout + `\n[timing: ${ev.stage}${ev.attempt === undefined ? "" : ` attempt=${ev.attempt}`} ${ev.durationMs}ms]\n` };
    case "start":
      return {
        ...p,
        phase: "spawning",
        runAgent: {
          id: ev.agentId,
          model: ev.agentModel ?? null,
          effort: ev.agentEffort ?? null,
        },
      };
    case "phase":
      return RUN_PHASES.includes(ev.phase) ? { ...p, phase: ev.phase } : p;
    case "agent-stdout":
      return { ...p, stdout: p.stdout + ev.data, phase: "agent-running" };
    case "agent-stderr":
      return { ...p, stdout: p.stdout + ev.data };
    case "validation-error":
      return {
        ...p,
        validationErrors: ev.errors,
        attempts: ev.attempt + 1,
        stdout: p.stdout + `\n--- retry ${ev.attempt + 1} ---\n`,
      };
    case "cancelled":
      return INITIAL_GEN_PROGRESS;
    case "done":
      return {
        ...p,
        phase: "done",
        attempts: ev.attempts,
        result: {
          slug: ev.slug,
          url: ev.url,
          attempts: ev.attempts,
          autoFiledUnder: ev.autoFiledUnder ?? null,
        },
      };
    case "error":
      return {
        ...p,
        phase: "error",
        errorMessage: genErrorMessage(ev),
        validationErrors: ev.errors ?? p.validationErrors,
        refusal: genEventRefusal(ev),
      };
    default:
      return p;
  }
}
