import { describe, expect, it } from "vitest";
import { confirmationFor, readCheckoutRefusal, type CheckoutRemedyRefusal } from "./checkout-refusal";

const missing: CheckoutRemedyRefusal = {
  code: "evidence-missing",
  remedy: "fetch-then-confirm",
  values: ["F00DFEED0000", "c0ffee1"],
  readAt: 1_790_000_000_000,
  message: "Run `git fetch origin` in the code repository's main checkout. Nothing was written.",
};

/**
 * A Missing-evidence confirmation re-sends exactly what its refusal gave
 * (ADR-0059): the values as the Page stores them and the read time the main
 * checkout's fetch must postdate. Every surface builds its answer here.
 */
describe("confirmationFor", () => {
  it("answers an evidence-missing refusal with its values and readAt, unchanged", () => {
    const confirmation = confirmationFor(missing);

    expect(confirmation).toStrictEqual({ shas: ["F00DFEED0000", "c0ffee1"], readAt: 1_790_000_000_000 });
    // A copy: the refusal a surface keeps on screen is not the one it sends.
    expect(confirmation?.shas).not.toBe(missing.values);
  });

  it("answers no other code, and no refusal without a read time or values", () => {
    expect(confirmationFor({ ...missing, code: "checkout-behind", readAt: null })).toBeNull();
    expect(confirmationFor({ ...missing, code: "shallow-history", readAt: null })).toBeNull();
    expect(confirmationFor({ ...missing, readAt: null })).toBeNull();
    expect(confirmationFor({ ...missing, values: [] })).toBeNull();
  });
});

describe("readCheckoutRefusal", () => {
  it("carries a refusal of the declared shape, and only its fields", () => {
    expect(readCheckoutRefusal({ ...missing, kind: "needs-checkout-remedy", error: "x" })).toStrictEqual(
      missing,
    );
  });

  it.each([
    ["a code it cannot name", { ...missing, code: "evidence-gone" }],
    ["a remedy it cannot name", { ...missing, remedy: "rebase" }],
    ["a value that is not a string", { ...missing, values: ["c0ffee1", 7] }],
    ["a read time that is not a number", { ...missing, readAt: "1790000000000" }],
    ["no read time at all", { ...missing, readAt: undefined }],
    ["no message", { ...missing, message: undefined }],
    ["no object", "evidence-missing"],
  ])("drops %s", (_, raw) => {
    expect(readCheckoutRefusal(raw)).toBeNull();
  });
});
