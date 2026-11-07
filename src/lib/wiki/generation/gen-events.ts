/**
 * The GenEvent contract — the wire vocabulary of Page generation, shared by
 * both sides of it.
 *
 * `generatePage`/`regeneratePage` emit typed GenEvents; the process-owned run
 * (`gen-run`, COD-195) folds them with the server-side `gen-progress` reducer into the
 * `GenProgress` its snapshot carries, and every generation surface renders
 * that progress with the shared phase vocabulary. This module holds:
 *
 *   - the GenEvent/GenPhase types (generate-page.ts re-exports them, so the
 *     server pipeline and the MCP bundle keep their import surface)
 *   - `GenRequest`, the body `/api/generate/run` validates
 *   - the browser-safe GenProgress shape and initial state
 *
 * Deliberately React-free, framework-free and transport-free: the browser
 * client is `gen-run-client`, so the server pipeline that imports this module
 * reaches no browser code (no fetch, no stored preferences).
 */

import type { PageType, Provenance } from "@/lib/wiki/page/schema";
import type { RunAgentRef } from "@/lib/runs/run-model";

import {
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";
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

/** The /api/generate/run POST body. */
export type GenRequest = {
  agentId: string;
  /**
   * Optional `--model` selection for the agent CLI (validated server-side);
   * absent runs the Agent's own default.
   */
  model?: string;
  /** Optional model-specific effort (validated server-side). */
  effort?: string;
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

/** The run phases plus the UI's resting states. */
export type GenUiPhase = "idle" | GenPhase | "done" | "error";

type GenResultSummary = {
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
