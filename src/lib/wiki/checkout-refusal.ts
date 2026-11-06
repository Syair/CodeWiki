/**
 * The one shape every write refused for the checkout's sake carries (ADR-0059):
 * a stamping write that **Monotone capture** (I6) would not let move a Page's
 * evidence behind a value the Page already holds, or a refresh refused before
 * its Agent was paid because the Page is **Checkout behind**.
 *
 * Client-safe: types, constants and pure functions only, so the reader's
 * dialogs, the repair panel, the drift dashboard and the MCP schemas share it
 * with the server that fills it in. The words themselves are built in one
 * place per text (`monotone-capture.ts` for I6, `remedyInstruction` for each
 * remedy), never here.
 */

import type { z } from "zod";
import { CHECKOUT_REMEDIES, type CheckoutRemedy } from "./placement-summary";
import type { MissingEvidenceConfirmationSchema } from "./wire-schemas";

/**
 * Why the checkout keeps the write from landing. One per remedy, so a surface
 * can branch on the code without parsing the message:
 *
 * - `checkout-behind`: a value is placed newer than the stamp (pull);
 * - `shallow-history`: a shallow clone could not place a value (fetch full
 *   history);
 * - `evidence-missing`: a value is absent from a wiki repository's code clone,
 *   where it may simply be newer than the last fetch (fetch, then a human
 *   Missing-evidence confirmation).
 */
export const CHECKOUT_REFUSAL_CODES = [
  "checkout-behind",
  "shallow-history",
  "evidence-missing",
] as const;

export type CheckoutRefusalCode = (typeof CHECKOUT_REFUSAL_CODES)[number];

export type CheckoutRemedyRefusal = {
  /**
   * What the reader does in the code repository: `pull`, `fetch-full-history`,
   * or `fetch-then-confirm` for `evidence-missing`, whose confirmation
   * answers {@link readAt}.
   */
  remedy: CheckoutRemedy;
  code: CheckoutRefusalCode;
  /** The Page's evidence values behind the refusal, exactly as it stores them. */
  values: string[];
  /**
   * When the refused read was taken, in epoch ms rounded down to 2 s, for a
   * Missing-evidence confirmation to answer; null for every other code. Never
   * persisted (ADR-0059).
   */
  readAt: number | null;
  /** The one wording of this refusal, which every surface prints as is. */
  message: string;
};

/**
 * A human's **Missing-evidence confirmation** (ADR-0059): each value in
 * `shas`, absent from a wiki repository's code clone even after a fetch in its
 * main checkout (or through its git common dir where it has none), was never
 * on the trunk, so a write may go ahead over it. `readAt`
 * is the read time an `evidence-missing` refusal reported ({@link
 * CheckoutRemedyRefusal.readAt}), which the confirmation answers: a fetch
 * recorded after it shows the values were looked for. Per-call authority data,
 * never a policy flag (ADR-0047:10, :52), and never persisted.
 * `monotone-capture.ts` checks it; its wire rules are
 * `MissingEvidenceConfirmationSchema`'s, which every surface reads it by.
 */
export type MissingEvidenceConfirmation = z.output<typeof MissingEvidenceConfirmationSchema>;

export function isCheckoutRefusalCode(code: string): code is CheckoutRefusalCode {
  return (CHECKOUT_REFUSAL_CODES as readonly string[]).includes(code);
}

/**
 * A Checkout refusal read off the wire (a generation event, a repair's 409
 * body), or null. Wire data is untrusted JSON, so only a refusal whose every
 * field has its declared shape is carried, and only those fields: a surface
 * that branches on the code or the remedy must never see one it cannot name,
 * and a Missing-evidence confirmation answers `readAt`, so a missing or
 * non-numeric one drops the whole refusal rather than reading as no read time.
 */
export function readCheckoutRefusal(raw: unknown): CheckoutRemedyRefusal | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { code, remedy, values, readAt, message } = raw as Record<string, unknown>;
  if (typeof code !== "string" || !isCheckoutRefusalCode(code)) return null;
  if (!(typeof remedy === "string" && (CHECKOUT_REMEDIES as readonly string[]).includes(remedy))) {
    return null;
  }
  if (!Array.isArray(values) || !values.every((value) => typeof value === "string")) return null;
  if (readAt !== null && !(typeof readAt === "number" && Number.isFinite(readAt))) return null;
  if (typeof message !== "string") return null;
  return {
    code,
    remedy: remedy as CheckoutRemedy,
    values: [...(values as string[])],
    readAt,
    message,
  };
}

/**
 * Where a Missing-evidence confirmation is taken, for a surface that cannot
 * take one itself: the drift dashboard's batch results. A refresh's is sent
 * from the Page's freshness dialog (ADR-0059), which is what the dashboard's
 * fetch-then-confirm chip says too; the repair panel and the malformed-Page
 * reformat surfaces answer their own writes' refusals in place.
 */
export const CONFIRM_FROM_THE_PAGE =
  "Open the Page to confirm: its freshness dialog takes the confirmation.";

/**
 * The same, for a pass that writes many Pages as one reviewed decision
 * (Refresh Areas, Consolidation, the Category pass). None takes a
 * confirmation, which answers one Page's refusal, so the human confirms on
 * the Page the refusal names, whose confirmed write replaces the missing
 * evidence, and then runs the pass again.
 */
export const CONFIRM_FROM_THE_PAGE_THEN_RERUN =
  "Open that Page to confirm: its freshness dialog takes the confirmation. " +
  "Then run this pass again.";

/**
 * The Missing-evidence confirmation a human sends in answer to `refusal`, or
 * null when it takes none. Only an `evidence-missing` refusal that lists
 * values and carries its read time is answered, and the answer re-sends both
 * exactly as the refusal gave them (ADR-0059): the values as the Page stores
 * them, and the read time the confirming fetch must postdate. Every
 * surface that confirms builds its answer here, so no two can send different
 * answers to one refusal.
 */
export function confirmationFor(
  refusal: Pick<CheckoutRemedyRefusal, "code" | "values" | "readAt">,
): MissingEvidenceConfirmation | null {
  if (refusal.code !== "evidence-missing") return null;
  if (refusal.readAt === null || refusal.values.length === 0) return null;
  return { shas: [...refusal.values], readAt: refusal.readAt };
}
