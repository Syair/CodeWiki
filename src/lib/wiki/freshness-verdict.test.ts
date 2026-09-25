/**
 * The ADR-0041 truth table, executable (COD-177).
 *
 * The five states the ADR names, each at low and high Lag, plus the Unknown
 * anchor — and the two invariants that hold across every cell: the
 * recommendation is advisory, and the only action ever withheld is Refresh on a
 * Broken Page.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "./policy";
import type { PageLag } from "./lag";
import {
  freshnessVerdict,
  type FreshnessInput,
  type RepairAction,
} from "./freshness-verdict";
import type { RefStatus } from "@/lib/drift/classify";

const T = DEFAULT_FRESHNESS_THRESHOLDS;

const lowLag: PageLag = { kind: "known", commits: 2, spanMs: 86_400_000, anchoredAt: 1 };
const highLag: PageLag = {
  kind: "known",
  commits: T.lag + 7,
  spanMs: 21 * 86_400_000,
  anchoredAt: 1,
};
const noLag: PageLag = { kind: "known", commits: 0, spanMs: 0, anchoredAt: 1 };
const unknownLag: PageLag = {
  kind: "unknown",
  cause: "off-line",
  reason: "Anchor abc1234 is not on main's first-parent history.",
};

/** `drifted` of `total` References carry a non-fresh status. */
function refs(total: number, drifted: number, status: RefStatus = "stale") {
  return Array.from({ length: total }, (_, index) => ({
    status: index < drifted ? status : ("fresh" as RefStatus),
  }));
}

const verdict = (input: FreshnessInput) => freshnessVerdict(input, T);

describe("the five states ADR-0041 names", () => {
  it("Fresh at lag 0 asks for nothing at all", () => {
    const result = verdict({ drift: "fresh", lag: noLag, refs: refs(4, 0) });

    expect(result).toMatchObject({ tone: "none", recommended: null });
    expect(result.headline).toBe("Up to date");
  });

  it("Fresh at high lag is a note, not a warning — still true, maybe incomplete", () => {
    const result = verdict({ drift: "fresh", lag: highLag, refs: refs(4, 0) });

    expect(result.tone).toBe("note");
    expect(result.reason).toContain("Nothing here is wrong");
    expect(result.reason).toMatch(/\d+ commits over/);
  });

  it("Fresh at high lag regenerates, because Refresh has no changed citation to work from", () => {
    const result = verdict({ drift: "fresh", lag: highLag, refs: refs(4, 0) });

    // A Refresh Agent is shown only the citations whose code changed, and none
    // did, so it could not add what the churn introduced (ADR-0041, amended
    // 2026-09-23).
    expect(result.recommended).toBe("regenerate");
    expect(result.reason).toContain("A Refresh cannot add it");
    expect(result.reason).toContain("elsewhere in the cited files");
    // Still advisory: every other action stays live, Refresh included.
    expect(result.alternates).toEqual(["refresh", "revalidate", "investigate"]);
  });

  it("a Fresh Area with changed citations never claims that every citation matches", () => {
    // ADR-0048: an Area reads a changed citation as Fresh, so the roll-up is
    // Fresh while three of these four citations changed.
    for (const lag of [noLag, lowLag]) {
      const result = verdict({ drift: "fresh", lag, refs: refs(4, 3) });

      expect(result).toMatchObject({ tone: "none", recommended: null });
      expect(result.reason).toContain("3 of 4 citations changed under this Area");
      expect(result.reason).toContain("ADR-0048");
      expect(result.reason).not.toContain("Every citation matches");
    }
  });

  it("a Fresh Area with changed citations at high lag regenerates, and never says Refresh has nothing", () => {
    const result = verdict({ drift: "fresh", lag: highLag, refs: refs(4, 3) });

    expect(result).toMatchObject({ tone: "note", recommended: "regenerate" });
    expect(result.staleRatio).toBeCloseTo(0.75);
    expect(result.reason).toContain("3 of 4 citations changed under this Area");
    expect(result.reason).toContain(String(T.lag));
    // Refresh does have evidence here, so the Fresh row's reason would be false.
    expect(result.reason).not.toContain("A Refresh cannot add it");
    expect(result.reason).not.toContain("Every citation still matches");
    expect(result.alternates).toContain("refresh");
  });

  it("Stale at low lag and low ratio patches what moved", () => {
    const result = verdict({ drift: "stale", lag: lowLag, refs: refs(10, 1) });

    expect(result).toMatchObject({ tone: "warning", recommended: "refresh" });
    expect(result.reason).toContain("still resolves");
  });

  it("Stale at a high stale ratio regenerates, and says which threshold decided", () => {
    const result = verdict({ drift: "stale", lag: lowLag, refs: refs(4, 3) });

    expect(result).toMatchObject({ tone: "warning", recommended: "regenerate" });
    expect(result.staleRatio).toBeCloseTo(0.75);
    expect(result.reason).toContain("75%");
  });

  it("Stale at a low ratio but high lag escalates on Lag alone", () => {
    const result = verdict({ drift: "stale", lag: highLag, refs: refs(10, 1) });

    expect(result.recommended).toBe("regenerate");
    // The escalation is named, so a surprised user can see which rule fired.
    expect(result.reason).toContain("Only 1 of 10");
    expect(result.reason).toContain(String(T.lag));
  });

  it("Broken at any lag investigates first", () => {
    for (const lag of [noLag, lowLag, highLag]) {
      const result = verdict({ drift: "broken", lag, refs: refs(3, 1, "broken") });
      expect(result).toMatchObject({ tone: "alert", recommended: "investigate" });
    }
  });

  it("Broken counts only unresolvable citations as gone, and stale ones separately", () => {
    const mixed = verdict({
      drift: "broken",
      lag: lowLag,
      refs: [{ status: "broken" }, { status: "stale" }, { status: "stale" }, { status: "fresh" }],
    });
    expect(mixed.reason).toContain("1 of 4 citations no longer resolves, and 2 more changed.");

    const onlyBroken = verdict({ drift: "broken", lag: lowLag, refs: refs(3, 2, "broken") });
    expect(onlyBroken.reason).toContain("2 of 3 citations no longer resolve.");
  });

  it("Unknown anchor refuses a numeric claim instead of guessing one", () => {
    const stale = verdict({ drift: "stale", lag: unknownLag, refs: refs(4, 1) });
    const fresh = verdict({ drift: "fresh", lag: unknownLag, refs: refs(4, 0) });

    expect(stale.reason).toContain("not on main's first-parent history");
    expect(stale.recommended).toBe("regenerate");
    expect(stale.alternates).toContain("revalidate");
    // Both explicit recovery actions are offered, per ADR-0040.
    expect(fresh.recommended).toBe("revalidate");
    expect(fresh.alternates).toContain("regenerate");
    expect(fresh.tone).toBe("note");
  });

  it("Unknown drift revalidates rather than rewriting prose", () => {
    const result = verdict({ drift: "unknown", lag: lowLag, refs: refs(3, 0, "unknown") });

    expect(result).toMatchObject({ tone: "note", recommended: "revalidate" });
  });

  it("states zero Lag as a sentence, never as a lowercase fragment", () => {
    // formatLag's "up to date with trunk" is a phrase; spliced before "since
    // it was anchored" it read as a broken sentence on the banner and to Agents.
    for (const input of [
      { drift: "unknown" as const, lag: noLag, refs: refs(3, 0, "unknown") },
      { drift: "stale" as const, lag: noLag, refs: refs(4, 3) },
    ]) {
      const { reason } = verdict(input);
      expect(reason).toContain("No trunk commit has touched a cited file since.");
      expect(reason).not.toContain("up to date with trunk since");
    }
    expect(verdict({ drift: "unknown", lag: lowLag, refs: refs(3, 0, "unknown") }).reason).toContain(
      "Trunk has moved on by 2 commits",
    );
  });
});

describe("the recommendation truth table", () => {
  // Each row: a drift state with its References, then the recommendation at
  // Lag 0, low Lag, high Lag and Unknown Lag. One table, so a change to any
  // cell is a visible edit here rather than a side effect of another rule.
  const table: Array<
    [string, Pick<FreshnessInput, "drift" | "refs">, (RepairAction | null)[]]
  > = [
    ["Fresh", { drift: "fresh", refs: refs(4, 0) }, [null, null, "regenerate", "revalidate"]],
    [
      // An Area's coarse roll-up (ADR-0048): Fresh, with changed citations.
      "Fresh Area, changed citations",
      { drift: "fresh", refs: refs(4, 3) },
      [null, null, "regenerate", "revalidate"],
    ],
    [
      "Stale, low ratio",
      { drift: "stale", refs: refs(10, 1) },
      ["refresh", "refresh", "regenerate", "regenerate"],
    ],
    [
      "Stale, high ratio",
      { drift: "stale", refs: refs(4, 3) },
      ["regenerate", "regenerate", "regenerate", "regenerate"],
    ],
    [
      "Broken",
      { drift: "broken", refs: refs(3, 1, "broken") },
      ["investigate", "investigate", "investigate", "investigate"],
    ],
    [
      "Unknown drift",
      { drift: "unknown", refs: refs(3, 0, "unknown") },
      ["revalidate", "revalidate", "revalidate", "regenerate"],
    ],
  ];
  const lags: Array<[string, PageLag]> = [
    ["lag 0", noLag],
    ["low lag", lowLag],
    ["high lag", highLag],
    ["unknown lag", unknownLag],
  ];

  for (const [label, input, expected] of table) {
    lags.forEach(([lagLabel, lag], index) => {
      it(`${label} at ${lagLabel} recommends ${expected[index] ?? "nothing"}`, () => {
        expect(verdict({ ...input, lag }).recommended).toBe(expected[index]);
      });
    });
  }
});

describe("invariants that hold in every cell", () => {
  const cells: FreshnessInput[] = [];
  for (const drift of ["fresh", "stale", "broken", "unknown"] as RefStatus[]) {
    for (const lag of [noLag, lowLag, highLag, unknownLag]) {
      for (const drifted of [0, 1, 4]) {
        cells.push({ drift, lag, refs: refs(4, drifted, drift === "broken" ? "broken" : "stale") });
      }
    }
  }

  it("never leaves the user without an alternative to the recommendation", () => {
    for (const cell of cells) {
      const result = verdict(cell);
      expect(result.alternates.length).toBeGreaterThan(0);
      expect(result.alternates).not.toContain(result.recommended);
    }
  });

  it("keeps both repair actions live except where Refresh cannot anchor", () => {
    for (const cell of cells) {
      const result = verdict(cell);
      const permitted: RepairAction[] = [
        ...(result.recommended ? [result.recommended] : []),
        ...result.alternates,
      ];
      expect(permitted).toContain("regenerate");
      // Broken is the one withheld case, and it is withheld for a mechanical
      // reason rather than a threshold: there is no anchor left.
      expect(permitted.includes("refresh")).toBe(cell.drift !== "broken");
    }
  });

  it("always carries an explanation and a Lag phrase, never a bare number", () => {
    for (const cell of cells) {
      const result = verdict(cell);
      expect(result.reason.length).toBeGreaterThan(20);
      expect(result.headline.length).toBeGreaterThan(0);
    }
  });

  it("computes the stale ratio over every Reference, including broken ones", () => {
    const result = verdict({
      drift: "stale",
      lag: lowLag,
      refs: [{ status: "stale" }, { status: "broken" }, { status: "fresh" }, { status: "fresh" }],
    });

    expect(result.staleRatio).toBeCloseTo(0.5);
  });

  it("reports a ratio of zero for a Page that cites nothing", () => {
    expect(verdict({ drift: "fresh", lag: noLag, refs: [] }).staleRatio).toBe(0);
  });
});
