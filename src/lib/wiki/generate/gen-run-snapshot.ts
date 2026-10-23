/**
 * The generation-run snapshot vocabulary, and the pure functions that read it.
 *
 * Split from `gen-run` because that module reaches the whole generation
 * pipeline (`generate-page` → tree-sitter WASM, git, the filesystem) and must
 * never be pulled into a browser bundle, while the phase predicate and the
 * snapshot→outcome mapping are needed on both sides of the wire.
 *
 * The alternative is what `refresh-run` ended up with: `drift-dashboard`
 * re-declares its own `isRefreshRunInFlight` locally to dodge the import. One
 * copy of a phase predicate is worth a file.
 */

import type { GenOutcome, GenProgress } from "./gen-events";
// `run-store` has no runtime imports of its own, so the phase vocabulary is
// safe to share with the browser; only the factory below it is server-side.
import { isRunInFlight, type RunPhase } from "@/lib/wiki/runtime/run-store";
import type { PageType, Provenance } from "@/lib/wiki/page/schema";

export type GenRunPhase = RunPhase;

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

export type GenRunSnapshot = {
  id: string;
  projectPath: string;
  phase: GenRunPhase;
  target: GenRunTarget;
  agent: { id: string; model: string | null; effort: string | null };
  /** The same shape the modals already render, folded server-side. */
  progress: GenProgress;
  startedAt: string;
  updatedAt: string;
  lastActivityAt: string;
  heartbeatAt: string;
  error?: string;
};

export const isGenRunInFlight = isRunInFlight;

/**
 * The terminal snapshot as the `GenOutcome` every calling surface already
 * branches on. `null` while the run is still in flight — callers poll until
 * this returns a value, which is the polling equivalent of the streaming
 * consumer's "fold the terminal event".
 */
export function genOutcomeFromSnapshot(
  snapshot: GenRunSnapshot,
): GenOutcome | null {
  if (isGenRunInFlight(snapshot.phase)) return null;
  if (snapshot.phase === "cancelled") {
    return { ok: false, cancelled: true, message: "Cancelled" };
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
  const refusal = snapshot.progress.refusal;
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
