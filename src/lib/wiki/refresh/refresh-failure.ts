/**
 * Why a refresh or a Revalidation wrote nothing, in surface-neutral words:
 * the reader's dialogs, the drift dashboard, the Live endpoint and the CLI
 * all print these, each adding only where its own human confirms missing
 * evidence (the `confirmHint`), since that is the one thing a surface words
 * for itself: the reader's freshness dialog, a terminal command line, a
 * hand-off for an Agent that cannot confirm at all.
 *
 * Client-safe: types and pure functions only.
 */

import { CANCELLED_MESSAGE } from "@/lib/agents/cancellation";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import type { RefreshPageResult, RevalidatePageResult } from "./page-refresh";

/** The one wording of a write refused for another holding the wiki's lock. */
export const WIKI_WRITE_BUSY = "Another wiki write is in progress. Try again shortly.";

/** The one wording of a Page a write was asked to act on that is not there. */
export function pageNotFoundMessage(slug: string): string {
  return `Page "${slug}" was not found.`;
}

/**
 * A Checkout refusal (ADR-0059) in the words every surface prints, per code.
 * Its message is the one wording the server built (`monotone-capture.ts` for
 * Monotone capture, the refresh preflight for a Checkout-behind Page), and it
 * already ends with the instruction: pull, or fetch full history, or fetch in
 * the main checkout (through the common dir where there is none) and have a
 * human confirm. Only `evidence-missing` needs a word more, where to confirm,
 * which is the surface's `confirmHint`.
 *
 * Exhaustive over the codes, so a new one fails the build here rather than
 * reading as another's.
 */
export function checkoutRefusalMessage(
  refusal: CheckoutRemedyRefusal,
  confirmHint?: string,
): string {
  switch (refusal.code) {
    case "checkout-behind":
    case "shallow-history":
      return refusal.message;
    case "evidence-missing":
      return confirmHint ? `${refusal.message} ${confirmHint}` : refusal.message;
    default: {
      const unhandled: never = refusal.code;
      return `${(refusal as { message: string }).message} (${String(unhandled)})`;
    }
  }
}

/** A Page refresh result that wrote nothing and asks nothing of the user. */
export type RefreshFailure = Exclude<
  RefreshPageResult,
  { status: "updated" | "revalidation-required" }
>;

/**
 * Why a refresh wrote nothing. Exhaustive over the statuses, so a new refusal
 * fails the build here instead of falling through to another status's words:
 * each surface once carried its own chain of conditionals ending in "was not
 * found", and a status neither chain named read as a missing Page.
 */
export function refreshFailureMessage(outcome: RefreshFailure, confirmHint?: string): string {
  switch (outcome.status) {
    case "conflict":
    case "needs-clean-source":
      return outcome.message;
    case "needs-checkout-remedy":
      return checkoutRefusalMessage(outcome, confirmHint);
    case "needs-full-repair":
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return WIKI_WRITE_BUSY;
    case "cancelled":
      return CANCELLED_MESSAGE;
    case "not-found":
      return pageNotFoundMessage(outcome.slug);
    default: {
      const unhandled: never = outcome;
      return String(unhandled);
    }
  }
}

/** A Revalidation result that wrote nothing. */
export type RevalidationFailure = Exclude<RevalidatePageResult, { status: "revalidated" }>;

/**
 * Why a Revalidation wrote nothing. Exhaustive for the same reason as
 * {@link refreshFailureMessage}; a status only a newer server sends still
 * reads as what it is rather than as a missing Page.
 */
export function revalidationFailureMessage(
  outcome: RevalidationFailure,
  confirmHint?: string,
): string {
  switch (outcome.status) {
    case "conflict":
      return outcome.message;
    case "needs-checkout-remedy":
      return checkoutRefusalMessage(outcome, confirmHint);
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return WIKI_WRITE_BUSY;
    case "forbidden":
      return REVALIDATION_FORBIDDEN;
    case "not-found":
      return pageNotFoundMessage(outcome.slug);
    default: {
      const unhandled: never = outcome;
      return `Revalidation did not complete (${String((unhandled as { status?: unknown }).status)}).`;
    }
  }
}
