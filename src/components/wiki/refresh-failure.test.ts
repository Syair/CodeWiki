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
  revalidationFailureMessage,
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

/** The reader's words for a Checkout refusal: its own message, plus where to confirm. */
function readerWords(refusal: CheckoutRemedyRefusal): string {
  return refusal.code === "evidence-missing"
    ? `${refusal.message} ${CONFIRM_FROM_THE_PAGE}`
    : refusal.message;
}

describe("Checkout refusal wording", () => {
  it.each(CHECKOUT_REFUSAL_CODES)(
    "words %s in the refusal's own message, never as a missing Page",
    (code) => {
      const refusal = refusalFor(code);
      const words = revalidationFailureMessage({
        status: "needs-checkout-remedy",
        slug: "auth",
        ...refusal,
      });

      expect(words.startsWith(refusal.message)).toBe(true);
      expect(words).not.toMatch(/not found/i);
    },
  );

  it("says where missing evidence is confirmed, and only for evidence-missing", () => {
    // A batch or a dashboard row sends no confirmation (ADR-0059); the Page's
    // freshness dialog does, so the words point there.
    const words = (code: CheckoutRefusalCode) =>
      refreshFailureMessage({ status: "needs-checkout-remedy", slug: "auth", ...refusalFor(code) });
    expect(words("evidence-missing")).toBe(
      `${refusalFor("evidence-missing").message} ${CONFIRM_FROM_THE_PAGE}`,
    );
    expect(words("checkout-behind")).toBe(refusalFor("checkout-behind").message);
    expect(words("shallow-history")).toBe(refusalFor("shallow-history").message);
  });
});

describe("revalidationFailureMessage", () => {
  it("shows a Monotone capture refusal in its own words, never as a missing Page (ADR-0059)", () => {
    expect(revalidationFailureMessage(behind)).toBe(behind.message);
  });

  it.each(CHECKOUT_REFUSAL_CODES)("words a %s Revalidation refusal per code", (code) => {
    const refusal = refusalFor(code);
    expect(
      revalidationFailureMessage({ status: "needs-checkout-remedy", slug: "auth", ...refusal }),
    ).toBe(readerWords(refusal));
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

describe("refreshFailureMessage", () => {
  it("shows a Checkout remedy refusal in its own words", () => {
    expect(refreshFailureMessage(behind)).toBe(behind.message);
  });

  it.each(CHECKOUT_REFUSAL_CODES)("words a %s refresh refusal per code", (code) => {
    const refusal = refusalFor(code);
    const words = refreshFailureMessage({ status: "needs-checkout-remedy", slug: "auth", ...refusal });
    expect(words).toBe(readerWords(refusal));
    expect(words).not.toMatch(/not found/i);
  });
});
