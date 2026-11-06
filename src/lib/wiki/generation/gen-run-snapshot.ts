/**
 * The generation-run snapshot vocabulary, and the pure functions that read it.
 *
 * Split from `gen-run` because that module reaches the whole generation
 * pipeline (`generate-page` → tree-sitter WASM, git, the filesystem) and must
 * never be pulled into a browser bundle, while the snapshot shape and the
 * snapshot→outcome mapping are needed on both sides of the wire.
 */

import { CANCELLED_MESSAGE } from "@/lib/agents/cancellation";
import type { GenOutcome, GenProgress } from "./gen-events";
import { isRunInFlight, type RunSnapshot } from "@/lib/runs/run-model";
import type { PageType, Provenance } from "@/lib/wiki/page/schema";
import { checkoutRefusalIn } from "@/lib/wiki/placement/checkout-refusal";

/**
 * What a run is producing. Enough for a reattaching client to decide whether
 * the in-flight run is the one it started — a modal reopened on a different
 * Page must not adopt someone else's progress.
 */
export type GenRunTarget = {
  topic: string;
  type: PageType | null;
  /** Regen-in-place target, or null for fresh generation. */
  overwriteSlug: string | null;
  reformat: boolean;
  provenance: Provenance | null;
  /**
   * Optional on purpose: absent and explicit `null` mean different things.
   * Absent is "no parent named", which is what enables auto-filing (ADR-0015);
   * `null` is the selection/expand path opting out of it.
   */
  parent?: string | null;
};

/** The generation-specific half of the snapshot. */
export type GenRunDetail = {
  target: GenRunTarget;
  /** The same shape the modals already render, folded server-side. */
  progress: GenProgress;
};

export type GenRunSnapshot = RunSnapshot<GenRunDetail>;

/**
 * The terminal snapshot as the `GenOutcome` every calling surface already
 * branches on. `null` while the run is still in flight — callers poll until
 * this returns a value, which is the polling equivalent of the streaming
 * consumer's "fold the terminal event".
 */
export function genOutcomeFromSnapshot(
  snapshot: GenRunSnapshot,
): GenOutcome | null {
  if (isRunInFlight(snapshot.phase)) return null;
  if (snapshot.phase === "cancelled") {
    return { ok: false, cancelled: true, message: CANCELLED_MESSAGE };
  }
  const result = snapshot.progress.result;
  if (snapshot.phase === "complete" && result) {
    return {
      ok: true,
      slug: result.slug,
      url: result.url,
      attempts: result.attempts,
      autoFiledUnder: result.autoFiledUnder,
    };
  }
  // The snapshot is wire data on the browser's side, so its refusal is read
  // by the one decoder every surface reads a refusal off the wire with.
  const refusal = checkoutRefusalIn(snapshot.progress);
  return {
    ok: false,
    cancelled: false,
    message:
      snapshot.error ??
      snapshot.progress.errorMessage ??
      // A `complete` run with no result means the pipeline returned without
      // emitting `done`; report it rather than inventing a success.
      "Run ended without a result",
    // The outcome a streaming consumer folds from the same event (ADR-0059):
    // a regeneration Monotone capture refused names its Checkout remedy on
    // either path.
    ...(refusal ? { refusal } : {}),
  };
}
