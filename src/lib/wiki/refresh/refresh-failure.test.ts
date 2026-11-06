import { describe, expect, it } from "vitest";
import {
  CHECKOUT_REFUSAL_CODES,
  CONFIRM_FROM_THE_PAGE,
  type CheckoutRefusalCode,
  type CheckoutRemedyRefusal,
} from "@/lib/wiki/placement/checkout-refusal";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import type { CheckoutRemedy } from "@/lib/wiki/placement/placement-summary";
import {
  refreshFailureMessage,
  refreshOutcome,
  revalidationFailureMessage,
  revalidationOutcome,
  type RefreshFailure,
  type RevalidationFailure,
} from "./refresh-failure";

const behind = {
  status: "needs-checkout-remedy" as const,
  slug: "login-flow",
  code: "checkout-behind" as const,
  remedy: "pull" as const,
  values: ["abcdef012345"],
  readAt: null,
  message: "This Page holds evidence newer than 0123456789ab. Pull main. Nothing was written.",
};

/** The remedy each code names, as the server pairs them. */
const REMEDY_OF: Record<CheckoutRefusalCode, CheckoutRemedy> = {
  "checkout-behind": "pull",
  "shallow-history": "fetch-full-history",
  "evidence-missing": "fetch-then-confirm",
};

function refusalFor(code: CheckoutRefusalCode): CheckoutRemedyRefusal {
  return {
    code,
    remedy: REMEDY_OF[code],
    values: ["abcdef012345"],
    readAt: code === "evidence-missing" ? 1_790_000_000_000 : null,
    message: `The ${code} refusal's own words, ending with its instruction. Nothing was written.`,
  };
}

/**
 * Both wordings as the reader asks for them, pointing missing evidence at the
 * Page's freshness dialog, so each rule below is held by refresh and
 * Revalidation alike.
 */
const WORDINGS = [
  ["refresh", (outcome: RefreshFailure) => refreshFailureMessage(outcome, CONFIRM_FROM_THE_PAGE)],
  ["Revalidation", (outcome: RevalidationFailure) => revalidationFailureMessage(outcome, CONFIRM_FROM_THE_PAGE)],
] as const;

describe.each(WORDINGS)("the reader's %s failure wording", (_name, words) => {
  it.each(CHECKOUT_REFUSAL_CODES)(
    "words a %s refusal in its own message, never as a missing Page",
    (code) => {
      const refusal = refusalFor(code);
      const worded = words({ status: "needs-checkout-remedy", slug: "auth", ...refusal });

      expect(worded.startsWith(refusal.message)).toBe(true);
      expect(worded).not.toMatch(/not found/i);
    },
  );

  it("points missing evidence at the Page's freshness dialog, and nothing else there", () => {
    // A batch or a dashboard row sends no confirmation (ADR-0059); the Page's
    // freshness dialog does, so the reader's words point there.
    const worded = (code: CheckoutRefusalCode) =>
      words({ status: "needs-checkout-remedy", slug: "auth", ...refusalFor(code) });

    expect(worded("evidence-missing")).toBe(
      `${refusalFor("evidence-missing").message} Open the Page to confirm: its freshness dialog takes the confirmation.`,
    );
    expect(worded("checkout-behind")).toBe(refusalFor("checkout-behind").message);
    expect(worded("shallow-history")).toBe(refusalFor("shallow-history").message);
  });
});

describe.each([
  ["refreshOutcome", refreshOutcome],
  ["revalidationOutcome", revalidationOutcome],
] as const)("%s of a Checkout refusal", (_name, outcomeOf) => {
  it.each(CHECKOUT_REFUSAL_CODES)("carries a %s refusal's own fields beside its words", (code) => {
    const refusal = refusalFor(code);
    const outcome = outcomeOf({ status: "needs-checkout-remedy", slug: "auth", ...refusal });

    expect(outcome.outcome).toBe("conflict");
    expect(outcome.message.startsWith(refusal.message)).toBe(true);
    // Only the refusal's own fields, not the result's status and slug.
    expect(outcome.refusal).toStrictEqual(refusal);
  });

  it("carries no refusal for any other answer", () => {
    expect(outcomeOf({ status: "busy" })).not.toHaveProperty("refusal");
    expect(outcomeOf({ status: "not-found", slug: "gone" })).not.toHaveProperty("refusal");
  });
});

describe("revalidationFailureMessage", () => {
  it("shows a Monotone capture refusal in its own words, never as a missing Page (ADR-0059)", () => {
    expect(revalidationFailureMessage(behind)).toBe(behind.message);
  });

  it("words a forbidden Revalidation as the caller's authority, not as a missing Page", () => {
    const words = revalidationFailureMessage({ status: "forbidden" });
    expect(words).toBe(REVALIDATION_FORBIDDEN);
    expect(words).toMatch(/Unattended run never attests a Page/);
    expect(words).toMatch(/only a human may confirm missing evidence/);
    expect(words).not.toMatch(/not found|not authorized/i);
  });

  it("keeps a missing Page's wording for a missing Page alone", () => {
    expect(revalidationFailureMessage({ status: "not-found", slug: "gone" })).toBe(
      'Page "gone" was not found.',
    );
  });
});
