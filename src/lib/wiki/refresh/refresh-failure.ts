/**
 * Why a refresh or a Revalidation wrote nothing, in surface-neutral words:
 * the reader's dialogs, the drift dashboard, the Live endpoint and the CLI
 * all print these, each adding only where its own human confirms missing
 * evidence (the `confirmHint`), since that is the one thing a surface words
 * for itself: the reader's freshness dialog, a terminal command line, a
 * hand-off for an Agent that cannot confirm at all.
 *
 * Each write also has one outcome function ({@link refreshOutcome},
 * {@link revalidationOutcome}): its result's outcome class beside those
 * words, so every transport maps a class once (an HTTP status, an exit code)
 * instead of keeping its own table of which status means what.
 *
 * Client-safe: types and pure functions only.
 */

import { CANCELLED_MESSAGE } from "@/lib/agents/cancellation";
import type { Outcome } from "@/lib/outcome";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import {
  checkoutRefusalFields,
  type CheckoutRemedyRefusal,
} from "@/lib/wiki/placement/checkout-refusal";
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
 * fails the build here instead of falling through to another status's words
 * (reading as a missing Page, say).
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

/**
 * What a write's result means for whoever asked: its class, its one wording,
 * and, when the checkout refused it (ADR-0059), the refusal itself, which a
 * transport carries under its one key (`RefusalCarrier`) so a surface acts on
 * it without parsing words.
 */
export type WriteOutcome = {
  outcome: Outcome;
  message: string;
  refusal?: CheckoutRemedyRefusal;
};

/**
 * A refresh result's outcome class and wording. Both answers that wrote or
 * judged the Page are `ok`: `revalidation-required` is the Agent's finding,
 * for a person to act on, not a refusal. Every refusal but a missing Page and
 * a held lock is the Page, its source or the checkout refusing a well-formed
 * request; a cancel is the caller's own, classed with them as it wrote nothing.
 */
export function refreshOutcome(result: RefreshPageResult, confirmHint?: string): WriteOutcome {
  switch (result.status) {
    case "updated":
      return {
        outcome: "ok",
        message: `Refreshed ${result.editsApplied} localized edit${result.editsApplied === 1 ? "" : "s"}.`,
      };
    case "revalidation-required":
      return {
        outcome: "ok",
        message:
          result.summary ||
          "The Agent believes the Page remains accurate; a person may Revalidate it.",
      };
    case "not-found":
      return { outcome: "not-found", message: refreshFailureMessage(result) };
    case "busy":
      return { outcome: "busy", message: refreshFailureMessage(result) };
    case "needs-checkout-remedy":
      return {
        outcome: "conflict",
        message: refreshFailureMessage(result, confirmHint),
        refusal: checkoutRefusalFields(result),
      };
    case "conflict":
    case "needs-clean-source":
    case "needs-full-repair":
    case "invalid":
    case "cancelled":
      return { outcome: "conflict", message: refreshFailureMessage(result, confirmHint) };
    default: {
      const unhandled: never = result;
      throw new Error(`Unclassified refresh result: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * A Revalidation result's outcome class and wording. A Page whose evidence
 * does not resolve (`invalid`) is the Page refusing the attestation, not a
 * malformed request, so it is a `conflict` like a Checkout refusal.
 */
export function revalidationOutcome(
  result: RevalidatePageResult,
  confirmHint?: string,
): WriteOutcome {
  switch (result.status) {
    case "revalidated":
      return {
        outcome: "ok",
        message:
          `Revalidated ${result.slug} at ${result.verifiedAtSha}` +
          (result.sourceClean
            ? " from a committed-clean source snapshot"
            : " using current source hashes") +
          ", without changing Page prose.",
      };
    case "forbidden":
      return { outcome: "forbidden", message: revalidationFailureMessage(result) };
    case "not-found":
      return { outcome: "not-found", message: revalidationFailureMessage(result) };
    case "busy":
      return { outcome: "busy", message: revalidationFailureMessage(result) };
    case "needs-checkout-remedy":
      return {
        outcome: "conflict",
        message: revalidationFailureMessage(result, confirmHint),
        refusal: checkoutRefusalFields(result),
      };
    case "conflict":
    case "invalid":
      return { outcome: "conflict", message: revalidationFailureMessage(result, confirmHint) };
    default: {
      const unhandled: never = result;
      throw new Error(`Unclassified Revalidation result: ${JSON.stringify(unhandled)}`);
    }
  }
}
