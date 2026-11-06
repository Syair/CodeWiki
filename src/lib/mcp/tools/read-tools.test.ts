import { describe, expect, it } from "vitest";
import type { CapabilityHit } from "@/lib/wiki/search/capability-search";
import { capabilitySummary } from "./read-tools";

describe("capabilitySummary", () => {
  const hit: CapabilityHit = {
    path: "src/cart.ts",
    symbol: "computeCartValue",
    purpose: "sum the total price of all items in a shopping cart",
    status: "exported",
    page: { slug: "cart-module", title: "Cart module" },
    score: 1,
    driftState: "fresh",
    verifiable: true,
    stale: false,
    checkoutBehind: false,
  };

  it("flags a Checkout-behind hit apart from an Unknown one, naming no remedy", () => {
    const summary = capabilitySummary([
      { ...hit, status: "internal", driftState: "unknown", verifiable: false, checkoutBehind: true },
      { ...hit, symbol: "cartLabel", driftState: "unknown", verifiable: false },
      { ...hit, symbol: "cartTotal", driftState: "stale", stale: true },
    ]);

    expect(summary.split("\n")).toEqual([
      "src/cart.ts # computeCartValue: sum the total price of all items in a shopping cart " +
        "[internal — export it, don't rewrite; checkout behind — not compared]",
      "src/cart.ts # cartLabel: sum the total price of all items in a shopping cart " +
        "[unknown — verify with get_source]",
      "src/cart.ts # cartTotal: sum the total price of all items in a shopping cart " +
        "[stale — verify with get_source]",
    ]);
    // The source here is older than the Page, so it cannot verify the hit.
    expect(summary.split("\n")[0]).not.toContain("get_source");
    // The remedy is the verdict's to word, once (ADR-0059).
    expect(summary).not.toMatch(/\b(pull|fetch)\b/i);
  });

  it("leaves a fresh exported hit unflagged, and says when nothing matched", () => {
    expect(capabilitySummary([hit])).toBe(
      "src/cart.ts # computeCartValue: sum the total price of all items in a shopping cart",
    );
    expect(capabilitySummary([])).toBe(
      "No existing capability matches — writing a new function is appropriate.",
    );
  });
});
