import { describe, expect, it } from "vitest";
import type { PageFreshness } from "@/lib/wiki/page-freshness";
import type { CapabilityHit } from "@/lib/wiki/capability-search";
import { capabilitySummary, freshnessNotice } from "./read-tools";

const base: PageFreshness = {
  state: "fresh",
  tone: "none",
  headline: "Up to date",
  reason: "Every citation matches.",
  recommended: null,
  lag: "up to date with trunk",
  lagCommits: 0,
  references: 3,
  role: "content",
  changed: [],
  unchecked: [],
};

describe("freshnessNotice", () => {
  it("says nothing for an up-to-date Page, so a fresh read costs no tokens", () => {
    expect(freshnessNotice(base)).toBeNull();
  });

  it("calls out a Page that cites nothing, even when its verdict is quiet", () => {
    expect(freshnessNotice({ ...base, references: 0 })).toContain("Not drift-tracked");
  });

  it("explains a Category shelf instead of warning about it", () => {
    const notice = freshnessNotice({ ...base, references: 0, role: "category" });
    expect(notice).toContain("Category shelf");
    expect(notice).not.toContain("Not drift-tracked");
  });

  const areaMoved = {
    ...base,
    role: "area" as const,
    changed: [{ path: "src/a.ts", symbol: "run", status: "stale" as const, reason: "body changed" }],
  };

  it("names the moved References under an Area whose coarse roll-up stays fresh", () => {
    const notice = freshnessNotice(areaMoved)!;
    expect(notice.startsWith(`Overview reads "Up to date": an Area's roll-up is coarse`)).toBe(true);
    expect(notice).toContain("src/a.ts#run (stale)");
    // The roll-up's own reason would contradict the list beside it.
    expect(notice).not.toContain("Every citation");
  });

  it("keeps the overview framing when Lag is high, never claiming every citation matches", () => {
    const notice = freshnessNotice({
      ...areaMoved,
      tone: "note",
      headline: "Still accurate, possibly incomplete",
      reason: "Every citation still matches, but 47 commits over 3 weeks touched the files this Page cites.",
      recommended: "regenerate",
      lag: "47 commits over 3 weeks",
      lagCommits: 47,
    })!;
    expect(notice.startsWith('Overview reads "Still accurate, possibly incomplete"')).toBe(true);
    expect(notice).toContain("Lag: 47 commits over 3 weeks.");
    expect(notice).toContain("src/a.ts#run (stale)");
    expect(notice).not.toContain("Every citation");
  });

  it("keeps the overview framing when Lag is unknown, carrying the recovery path", () => {
    const notice = freshnessNotice({
      ...areaMoved,
      tone: "note",
      headline: "Lag cannot be measured for this Page",
      reason: `Anchor f00d is not on main's first-parent history. Drift still reports "fresh".`,
      recommended: "revalidate",
      lag: "Anchor f00d is not on main's first-parent history. Revalidate or regenerate on main before trusting a Lag number.",
      lagCommits: null,
    })!;
    expect(notice.startsWith('Overview reads "Lag cannot be measured for this Page"')).toBe(true);
    expect(notice).toContain("Revalidate or regenerate on main");
    expect(notice).toContain("src/a.ts#run (stale)");
    expect(notice).not.toContain('Drift still reports "fresh"');
  });

  it("leads with the verdict and names what changed, capped with a remainder", () => {
    const changed = ["a", "b", "c", "d", "e", "f", "g"].map((symbol) => ({
      path: "src/auth.ts",
      symbol,
      status: "stale" as const,
      reason: "body changed",
    }));
    const notice = freshnessNotice({
      ...base,
      state: "stale",
      tone: "warning",
      headline: "Describes a world that moved",
      reason: "7 of 8 citations drifted.",
      recommended: "regenerate",
      changed,
    })!;
    expect(notice.startsWith("Describes a world that moved. 7 of 8 citations drifted.")).toBe(true);
    expect(notice).toContain("src/auth.ts#a (stale)");
    expect(notice).toContain("src/auth.ts#e (stale)");
    expect(notice).not.toContain("#f (stale)");
    expect(notice).toContain("and 2 more");
    // Ask's CLI transport has no get_source, so the notice names no tool.
    expect(notice).toContain("Check these against the current source");
    expect(notice).not.toContain("get_source");
  });

  it("lists citations it could not compare apart from changed ones, never as changed", () => {
    const notice = freshnessNotice({
      ...base,
      state: "unknown",
      tone: "note",
      headline: "Some citations could not be checked",
      reason: "Drift could not compare every citation against the current tree.",
      recommended: "revalidate",
      unchecked: [{ path: "src/a.ts", symbol: "run", reason: "Symbol matches more than one declaration." }],
    })!;
    expect(notice).toContain("Could not check: src/a.ts#run.");
    expect(notice).not.toContain("Changed citations");
  });

  it("labels a line-range citation by its range", () => {
    const notice = freshnessNotice({
      ...base,
      state: "broken",
      tone: "alert",
      headline: "A cited symbol is gone",
      reason: "1 of 1 citation no longer resolves.",
      recommended: "investigate",
      changed: [{ path: "config.yaml", lines: [3, 9], status: "broken", reason: "file missing" }],
    });
    expect(notice).toContain("config.yaml:3-9 (broken)");
  });
});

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
