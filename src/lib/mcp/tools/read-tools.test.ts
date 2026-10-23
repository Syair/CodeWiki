import { describe, expect, it } from "vitest";
import type { PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import type { CapabilityHit } from "@/lib/wiki/search/capability-search";
import { remedyInstruction } from "@/lib/wiki/citations/placement-summary";
import { capabilitySummary, freshnessNotice } from "./read-tools";

const base: PageFreshness = {
  state: "fresh",
  tone: "none",
  headline: "Up to date",
  reason: "Every citation matches.",
  recommended: null,
  alternates: ["refresh", "regenerate", "revalidate", "investigate"],
  humanOnly: [],
  remedy: null,
  missing: [],
  lag: "up to date with trunk",
  lagCommits: 0,
  basis: "origin/main@784ade4a1b2c",
  basisFacts: [],
  identityError: null,
  references: 3,
  role: "content",
  changed: [],
  unchecked: [],
  checkoutBehind: [],
};

const PULL = remedyInstruction("pull", "main");
const UNSHALLOW = remedyInstruction("fetch-full-history", "main");

/** A Page read on a checkout older than its evidence, as the verdict words it. */
const pulled: PageFreshness = {
  ...base,
  state: "unknown",
  tone: "note",
  headline: "Newer than this checkout",
  reason:
    "2 of 3 citations were not compared, because this Page holds evidence newer than this " +
    `checkout, whose working tree predates the code it describes. ${PULL}`,
  alternates: [],
  remedy: { kind: "pull", instruction: PULL },
  lagCommits: null,
  checkoutBehind: [
    { path: "src/tokens.ts", symbol: "refresh", reason: "Not compared: newer." },
    { path: "src/auth.ts", lines: [3, 9], reason: "Not compared: newer." },
  ],
};

/** How many times `needle` occurs in `text`. */
const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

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

  it("names the pull remedy once, and lists the held-back citations apart, never as ones to check", () => {
    const notice = freshnessNotice({
      ...pulled,
      changed: [{ path: "src/audit.ts", symbol: "audit", status: "stale", reason: "body changed" }],
    })!;

    expect(notice.startsWith("Newer than this checkout. 2 of 3 citations were not compared")).toBe(true);
    expect(notice).toContain("Pull main in the code repository before any write on this Page.");
    expect(occurrences(notice, PULL)).toBe(1);
    expect(notice).toContain(
      "Not compared, because their evidence is newer than this checkout: src/tokens.ts#refresh, src/auth.ts:3-9.",
    );
    // The compared citation that changed is still one to check; the held-back
    // ones are not, since this checkout's source is older than their evidence.
    const [check, behind] = notice.split("Not compared, because");
    expect(check).toContain("Changed citations: src/audit.ts#audit (stale).");
    expect(check).toContain("Check these against the current source");
    expect(behind).not.toContain("current source");
    expect(notice).not.toContain("Could not check");
  });

  it("names the fetch-full-history remedy", () => {
    const notice = freshnessNotice({
      ...base,
      state: "stale",
      tone: "note",
      headline: "History too shallow to judge",
      reason: `This clone is shallow, and this Page's evidence lies past the history it holds. ${UNSHALLOW}`,
      recommended: null,
      alternates: [],
      remedy: { kind: "fetch-full-history", instruction: UNSHALLOW },
    })!;

    expect(notice).toContain("Fetch full history (git fetch --unshallow) in the code repository before any write on this Page.");
    expect(occurrences(notice, UNSHALLOW)).toBe(1);
  });

  describe("under fetch then confirm (ADR-0059)", () => {
    const CONFIRM = remedyInstruction("fetch-then-confirm", "main");
    // After the instruction, which words the fetch for every layout.
    const HAND_OFF =
      "A human must run that fetch and confirm in CodeWiki; an Agent cannot. Hand these " +
      "values to a human: abc1234abc12, def5678def56.";
    const missing: PageFreshness = {
      ...base,
      tone: "note",
      headline: "Evidence missing from this clone",
      reason: `This Page holds evidence this clone of the code repository does not have. ${CONFIRM}`,
      recommended: null,
      alternates: [],
      humanOnly: ["regenerate", "revalidate"],
      remedy: { kind: "fetch-then-confirm", instruction: CONFIRM },
      missing: ["abc1234abc12", "def5678def56"],
    };

    it("hands the missing values to a human, after naming the remedy once", () => {
      const notice = freshnessNotice(missing)!;
      expect(notice).toBe(`Evidence missing from this clone. ${missing.reason} ${HAND_OFF}`);
      expect(occurrences(notice, CONFIRM)).toBe(1);
      expect(notice).toContain("main checkout");
    });

    it("hands them over on a Page that cites nothing, and under an Area's coarse roll-up", () => {
      const shelf = freshnessNotice({ ...missing, references: 0 })!;
      expect(shelf).toContain("Not drift-tracked");
      expect(shelf.endsWith(`${CONFIRM} ${HAND_OFF}`)).toBe(true);

      const area = freshnessNotice({
        ...missing,
        role: "area",
        state: "fresh",
        changed: [{ path: "src/a.ts", symbol: "run", status: "stale", reason: "body changed" }],
      })!;
      expect(area).not.toContain("Overview reads");
      expect(area).toContain(HAND_OFF);
    });

    it("hands nothing over under any other remedy, even with values missing", () => {
      const notice = freshnessNotice({ ...pulled, missing: ["abc1234abc12"] })!;
      expect(notice).not.toContain("Hand these values");
    });
  });

  it("never lets the Area override hide a remedy", () => {
    const notice = freshnessNotice({
      ...pulled,
      role: "area",
      state: "fresh",
      changed: [{ path: "src/a.ts", symbol: "run", status: "stale", reason: "body changed" }],
    })!;

    expect(notice.startsWith("Newer than this checkout.")).toBe(true);
    expect(notice).not.toContain("Overview reads");
    expect(occurrences(notice, PULL)).toBe(1);
    expect(notice).toContain("src/a.ts#run (stale)");
  });

  it("names a remedy on a Page that cites nothing, and once when a reason lacks it", () => {
    const shelf = freshnessNotice({ ...pulled, references: 0, checkoutBehind: [] })!;
    expect(shelf).toContain("Not drift-tracked");
    expect(occurrences(shelf, PULL)).toBe(1);

    const bare = freshnessNotice({ ...pulled, reason: "Held back." })!;
    expect(bare.startsWith(`Newer than this checkout. Held back. ${PULL}`)).toBe(true);
    expect(occurrences(bare, PULL)).toBe(1);
  });

  describe("the code identity a wiki repository records (ADR-0059:27)", () => {
    const stale: PageFreshness = {
      ...base,
      state: "stale",
      tone: "warning",
      headline: "A little behind",
      reason: "1 of 3 citations changed (33%).",
      recommended: "refresh",
      alternates: ["regenerate", "revalidate", "investigate"],
      changed: [{ path: "src/a.ts", symbol: "run", status: "stale", reason: "body changed" }],
    };
    const shallow: PageFreshness = {
      ...base,
      state: "fresh",
      tone: "note",
      headline: "History too shallow to judge",
      reason: `This clone is shallow, so it cannot verify its code identity. ${UNSHALLOW}`,
      alternates: [],
      remedy: { kind: "fetch-full-history", instruction: UNSHALLOW },
      basisFacts: ["code identity unverifiable (shallow)"],
    };
    const IDENTITY_ERROR =
      "CODEWIKI_TARGET (/work/other) is not the code repository this wiki documents: " +
      `/work/wiki/policy.json records code.root ${"9".repeat(40)}, and that clone does not have ` +
      "999999999999.";

    it("says a shallow wiki repository clone's code identity is unverifiable, after the basis label", () => {
      expect(freshnessNotice(shallow)).toBe(
        `History too shallow to judge. ${shallow.reason} ` +
          "Trunk basis origin/main@784ade4a1b2c (code identity unverifiable (shallow)).",
      );
    });

    it("says a wiki repository's code identity is not recorded, once there is a notice", () => {
      const unrecorded = { ...stale, basisFacts: ["code identity not recorded"] };
      expect(freshnessNotice(unrecorded)).toContain(
        "Trunk basis origin/main@784ade4a1b2c (code identity not recorded).",
      );
      // A quiet verdict stays quiet: there is nothing to qualify.
      expect(freshnessNotice({ ...base, basisFacts: ["code identity not recorded"] })).toBeNull();
    });

    it("names neither in an in-repo wiki", () => {
      const notice = freshnessNotice(stale)!;
      expect(notice).not.toContain("code identity");
      expect(notice).not.toContain("Trunk basis");
    });

    it("leads with the one configuration error in place of the basis label, even over a quiet verdict", () => {
      expect(freshnessNotice({ ...base, identityError: IDENTITY_ERROR })).toBe(IDENTITY_ERROR);

      const notice = freshnessNotice({
        ...stale,
        identityError: IDENTITY_ERROR,
        basisFacts: ["no local main"],
      })!;
      expect(notice).toBe(`${IDENTITY_ERROR} A little behind. 1 of 3 citations changed (33%).`);
      expect(notice).not.toContain("Trunk basis");
      expect(occurrences(notice, IDENTITY_ERROR)).toBe(1);
    });

    it("lists no citation and gives no advice to check against a source that is another repository's", () => {
      // The reader's dialog shows the configuration error in place of its
      // freshness advice; get_page must not send an Agent to the clone's
      // source either, which is not the code the Page documents.
      const notice = freshnessNotice({
        ...stale,
        identityError: IDENTITY_ERROR,
        unchecked: [{ path: "src/b.ts", symbol: "go", reason: "unresolved" }],
        checkoutBehind: [{ path: "src/c.ts", symbol: "later", reason: "newer" }],
      })!;
      expect(notice.startsWith(IDENTITY_ERROR)).toBe(true);
      expect(notice).not.toMatch(/Changed citations|Could not check|Not compared/);
      expect(notice).not.toMatch(/Check these against the current source/);
      expect(notice).not.toContain("src/a.ts");
    });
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
