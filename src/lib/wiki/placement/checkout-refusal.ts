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

import { z } from "zod";
import type { ActionFailure, ActionResult } from "@/lib/http/action-result";
import { CHECKOUT_REMEDIES, type CheckoutRemedy } from "./placement-summary";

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
 * {@link MissingEvidenceConfirmationSchema}'s, which every surface (the app
 * routes and `codewiki revalidate`) reads it by.
 */
export type MissingEvidenceConfirmation = z.output<typeof MissingEvidenceConfirmationSchema>;

/** A sha as git prints one and a Page stores one: short or full lowercase hex. */
export const SHA_PATTERN = /^[0-9a-f]{4,64}$/;

/** More values than any Page holds evidence for; a bound, not a policy. */
const MAX_CONFIRMED_SHAS = 64;
const SHA_RULE = "each sha must be 4 to 64 hex characters";
const SHAS_RULE = `shas must list 1 to ${MAX_CONFIRMED_SHAS} values`;
const READ_AT_RULE = "readAt must be a whole number of epoch milliseconds at or above 0";

/**
 * A human's **Missing-evidence confirmation** as any surface receives one
 * (ADR-0059): 1 to 64 distinct shas of 4 to 64 hex characters (lowercased,
 * so a value and its uppercase spelling count once), and the refusal's
 * `readAt`, a whole number of epoch ms at or above 0. It only keeps
 * malformed data out: the shas are compared with the Page's stored values as
 * strings and never reach a git argv, and Monotone capture judges the rest.
 */
const MissingEvidenceConfirmationSchema = z.object(
  {
    shas: z
      .array(
        z
          .string({ error: SHA_RULE })
          .trim()
          .toLowerCase()
          .regex(SHA_PATTERN, { error: SHA_RULE }),
        { error: SHAS_RULE },
      )
      .min(1, { error: SHAS_RULE })
      .max(MAX_CONFIRMED_SHAS, { error: SHAS_RULE })
      .superRefine((shas, ctx) => {
        const twice = shas.find((sha, index) => shas.indexOf(sha) !== index);
        if (twice !== undefined) ctx.addIssue({ code: "custom", message: `sha ${twice} is listed twice` });
      }),
    readAt: z
      .number({ error: READ_AT_RULE })
      .int({ error: READ_AT_RULE })
      .min(0, { error: READ_AT_RULE })
      .max(Number.MAX_SAFE_INTEGER, { error: READ_AT_RULE }),
  },
  { error: "expected an object with shas and readAt" },
);

/**
 * Read a confirmation off the wire, or say why it is not one, in the words
 * every surface prints after its own lead-in.
 */
export function readMissingEvidenceConfirmation(
  raw: unknown,
):
  | { ok: true; confirmation: z.output<typeof MissingEvidenceConfirmationSchema> }
  | { ok: false; why: string; field: "shas" | "readAt" | null } {
  const parsed = MissingEvidenceConfirmationSchema.safeParse(raw);
  if (parsed.success) return { ok: true, confirmation: parsed.data };
  const issue = parsed.error.issues[0];
  const field = issue?.path[0];
  return {
    ok: false,
    why: issue?.message ?? "malformed",
    field: field === "shas" || field === "readAt" ? field : null,
  };
}

function isCheckoutRefusalCode(code: string): code is CheckoutRefusalCode {
  return (CHECKOUT_REFUSAL_CODES as readonly string[]).includes(code);
}

/**
 * The refusal's own fields, carved out of a result that holds them beside
 * its own (a refresh's `status` and `slug`, a repair's `kind`), to travel
 * under the one key every answer carries a refusal by ({@link RefusalCarrier}).
 */
export function checkoutRefusalFields(result: CheckoutRemedyRefusal): CheckoutRemedyRefusal {
  const { code, remedy, values, readAt, message } = result;
  return { code, remedy, values: [...values], readAt, message };
}

/**
 * How every answer a Checkout refusal ended carries it to the browser
 * (ADR-0059): under `refusal`, beside whatever else it says. A refused
 * refresh's, Revalidation's and repair's body (`outcomeResponse`) and a
 * generation run's error event and progress all do, so one decoder,
 * {@link checkoutRefusalIn}, reads it off any of them.
 */
export type RefusalCarrier = { refusal?: CheckoutRemedyRefusal | null };

/**
 * The Checkout refusal an answer carries ({@link RefusalCarrier}), or null.
 * Wire data is untrusted JSON, so only a refusal whose every field has its
 * declared shape is carried, and only those fields: a surface that branches
 * on the code or the remedy must never see one it cannot name, and a
 * Missing-evidence confirmation answers `readAt`, so a missing or
 * non-numeric one drops the whole refusal rather than reading as no read time.
 */
export function checkoutRefusalIn(carrier: unknown): CheckoutRemedyRefusal | null {
  if (typeof carrier !== "object" || carrier === null) return null;
  const raw = (carrier as { refusal?: unknown }).refusal;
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
 * A write client's answer: the shared {@link ActionResult}, with a refused
 * write's Checkout refusal read off its body once ({@link checkoutRefusalIn}),
 * so no surface parses a failure body itself. `refusal` is null for every
 * other failure, a request that never reached the server included.
 */
export type RefusableResult<T> =
  | { ok: true; data: T }
  | (ActionFailure & { refusal: CheckoutRemedyRefusal | null });

/** `result` with its Checkout refusal read off ({@link RefusableResult}). */
export function withCheckoutRefusal<T>(result: ActionResult<T>): RefusableResult<T> {
  return result.ok ? result : { ...result, refusal: checkoutRefusalIn(result.body) };
}

/**
 * Where a Missing-evidence confirmation is taken, for a surface that cannot
 * take one itself: the drift dashboard's batch results, and the web app's
 * refresh and Revalidation routes for a refusal the dialog cannot answer in
 * place. A refresh's is sent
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
