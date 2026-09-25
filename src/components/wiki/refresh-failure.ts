import type { CheckoutRemedyRefusal } from "@/lib/wiki/checkout-refusal";
import type { RefreshPageResult, RevalidatePageResult } from "@/lib/wiki/page-refresh";
import type { RefreshTransportError } from "@/lib/wiki/page-refresh-client";

/** A Page refresh result that wrote nothing and asks nothing of the user. */
export type RefreshFailure =
  | Exclude<RefreshPageResult, { status: "updated" | "revalidation-required" }>
  | RefreshTransportError;

/**
 * Where a Missing-evidence confirmation is taken, for a surface that cannot
 * take one itself: the drift dashboard's batch results. Only a Page's
 * freshness dialog sends one (ADR-0059), which is what the dashboard's
 * fetch-then-confirm chip says too.
 */
export const CONFIRM_FROM_THE_PAGE =
  "Open the Page to confirm: its freshness dialog takes the confirmation.";

/**
 * A Checkout refusal (ADR-0059) in the words every refresh and Revalidation
 * surface prints, per code. Its message is the one wording the server built
 * (`monotone-capture.ts` for Monotone capture, the refresh preflight for a
 * Checkout-behind Page), and it already ends with the instruction: pull, or
 * fetch full history, or fetch in the main checkout and have a human confirm.
 * Only `evidence-missing` needs a word more, where to confirm, and a surface
 * that can confirm (the reader's dialog) shows its confirm step instead of
 * this text.
 *
 * Exhaustive over the codes, so a new one fails the build here rather than
 * reading as another's.
 */
export function checkoutRefusalMessage(refusal: CheckoutRemedyRefusal): string {
  switch (refusal.code) {
    case "checkout-behind":
    case "shallow-history":
      return refusal.message;
    case "evidence-missing":
      return `${refusal.message} ${CONFIRM_FROM_THE_PAGE}`;
    default: {
      const unhandled: never = refusal.code;
      return `${(refusal as { message: string }).message} (${String(unhandled)})`;
    }
  }
}

/**
 * Why a refresh wrote nothing, in the words both refresh surfaces show: the
 * drift dashboard's row and the reader's refresh dialog.
 *
 * Exhaustive over the statuses, so a new refusal fails the build here instead
 * of falling through to another status's words. Each surface once carried its
 * own chain of conditionals ending in "was not found", and a status neither
 * chain named read as a missing Page.
 */
export function refreshFailureMessage(outcome: RefreshFailure): string {
  switch (outcome.status) {
    case "transport-error":
    case "conflict":
    case "needs-clean-source":
      return outcome.message;
    case "needs-checkout-remedy":
      return checkoutRefusalMessage(outcome);
    case "needs-full-repair":
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return "Another wiki write is in progress. Try again shortly.";
    case "cancelled":
      return "Cancelled";
    case "not-found":
      return `Page "${outcome.slug}" was not found.`;
    default: {
      const unhandled: never = outcome;
      return String(unhandled);
    }
  }
}

/** A Revalidation result that wrote nothing. */
export type RevalidationFailure =
  | Exclude<RevalidatePageResult, { status: "revalidated" }>
  | RefreshTransportError;

/**
 * Why a Revalidation was refused for its caller (ADR-0059): an Unattended run
 * never attests a Page, and only a human confirms missing evidence. The
 * refusal carries no message of its own, so this is its one wording.
 */
export const REVALIDATION_FORBIDDEN =
  "This caller may not Revalidate this Page: an Unattended run never attests a Page, and " +
  "only a human may confirm missing evidence (ADR-0059). Nothing was written.";

/**
 * Why a Revalidation wrote nothing, in the reader dialog's words. Exhaustive
 * for the same reason as {@link refreshFailureMessage}: the chain it replaced
 * ended in "was not found", so any status it did not name, a new refusal
 * included, told the reader their Page was missing.
 */
export function revalidationFailureMessage(outcome: RevalidationFailure): string {
  switch (outcome.status) {
    case "transport-error":
    case "conflict":
      return outcome.message;
    case "needs-checkout-remedy":
      return checkoutRefusalMessage(outcome);
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return "Another wiki write is in progress. Try again shortly.";
    case "forbidden":
      return REVALIDATION_FORBIDDEN;
    case "not-found":
      return `Page "${outcome.slug}" was not found.`;
    default: {
      // Unreachable by type; a status only a newer server sends still reads
      // as what it is rather than as a missing Page.
      const unhandled: never = outcome;
      return `Revalidation did not complete (${String((unhandled as { status?: unknown }).status)}).`;
    }
  }
}
