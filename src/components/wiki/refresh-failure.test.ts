import { describe, expect, it } from "vitest";
import { refreshFailureMessage, revalidationFailureMessage } from "./refresh-failure";

const behind = {
  status: "needs-checkout-remedy" as const,
  slug: "login-flow",
  code: "checkout-behind" as const,
  remedy: "pull" as const,
  values: ["abcdef012345"],
  readAt: null,
  message: "This Page holds evidence newer than 0123456789ab. Pull main. Nothing was written.",
};

describe("revalidationFailureMessage", () => {
  it("shows a Monotone capture refusal in its own words, never as a missing Page (ADR-0059)", () => {
    expect(revalidationFailureMessage(behind)).toBe(behind.message);
  });

  it("keeps the other refusals' wording", () => {
    expect(revalidationFailureMessage({ status: "forbidden" })).toBe(
      "This caller is not authorized to Revalidate.",
    );
    expect(revalidationFailureMessage({ status: "not-found", slug: "gone" })).toBe(
      'Page "gone" was not found.',
    );
  });
});

describe("refreshFailureMessage", () => {
  it("shows a Checkout remedy refusal in its own words", () => {
    expect(refreshFailureMessage(behind)).toBe(behind.message);
  });
});
