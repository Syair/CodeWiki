/**
 * The one shape every write refused for the checkout's sake carries (ADR-0059):
 * a stamping write that **Monotone capture** (I6) would not let move a Page's
 * evidence behind a value the Page already holds, or a refresh refused before
 * its Agent was paid because the Page is **Checkout behind**.
 *
 * Client-safe: types and constants only, so the reader's dialogs, the drift
 * dashboard and the MCP schemas share it with the server that fills it in. The
 * words themselves are built in one place per text (`monotone-capture.ts` for
 * I6, `remedyInstruction` for each remedy), never here.
 */

import type { CheckoutRemedy } from "./placement-summary";

/**
 * Why the checkout keeps the write from landing. One per remedy, so a surface
 * can branch on the code without parsing the message:
 *
 * - `checkout-behind`: a value is placed newer than the stamp (pull);
 * - `shallow-history`: a shallow clone could not place a value (fetch full
 *   history);
 * - `evidence-missing`: a value is absent from a wiki repository's code clone,
 *   where it may simply be newer than the last fetch.
 */
export const CHECKOUT_REFUSAL_CODES = [
  "checkout-behind",
  "shallow-history",
  "evidence-missing",
] as const;

export type CheckoutRefusalCode = (typeof CHECKOUT_REFUSAL_CODES)[number];

export type CheckoutRemedyRefusal = {
  /**
   * What the reader does in the code repository. Null only for
   * `evidence-missing`, whose remedy (a fetch, then a human Missing-evidence
   * confirmation) is named only once the confirmation it ends in can be
   * recorded: no remedy ships before the path that resolves it.
   */
  remedy: CheckoutRemedy | null;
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

export function isCheckoutRefusalCode(code: string): code is CheckoutRefusalCode {
  return (CHECKOUT_REFUSAL_CODES as readonly string[]).includes(code);
}
