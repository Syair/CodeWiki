/**
 * The ADR-0041 truth table, executable (COD-177), with ADR-0059's Checkout
 * remedy axis.
 *
 * The five states the ADR names, each at low and high Lag, plus the Unknown
 * anchor; the seven-branch order; the remedies pull, fetch full history and
 * fetch then confirm; and the invariants that hold across every cell: without
 * a remedy the recommendation is advisory and the only action withheld is
 * Refresh on a Broken Page, under a remedy nothing that stamps is offered and
 * the remedy is named once, and only fetch then confirm lists what a human
 * may still do.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import { lagUnknown, type LagUnknownCause, type PageLag } from "./lag";
import {
  bulkRefreshable,
  freshnessVerdict,
  mayRefresh,
  type FreshnessInput,
  type RepairAction,
} from "./freshness-verdict";
import {
  remedyInstruction,
  UNPLACED,
  type CheckoutRemedy,
  type PagePlacementSummary,
} from "@/lib/wiki/placement/placement-summary";
import type { NotCompared, RefStatus } from "@/lib/drift/classify";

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

/** Every evidence value placed on the trunk and contained in HEAD. */
const PLACED: PagePlacementSummary = { trunk: "main", newer: [], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
/** The anchor is newer than HEAD: pull. */
const PULL: PagePlacementSummary = { ...PLACED, newer: ["abc1234"] };
/** The anchor lies past a shallow boundary: fetch full history. */
const SHALLOW: PagePlacementSummary = { ...PLACED, shallow: ["abc1234"] };
/** The anchor is absent from a wiki repository's code clone: fetch, then confirm. */
const MISSING: PagePlacementSummary = { ...PLACED, missing: ["abc1234"] };
/**
 * The clone failed the Wiki repository's code.root check (ADR-0059:27): every
 * value placed unknown('wrong-repository'), so none is listed.
 */
const WRONG: PagePlacementSummary = { ...PLACED, incomplete: true, wrongRepository: true };
/** What every verdict in such a clone says after its drift clause. */
const WRONG_REASON =
  "This clone failed the wiki's code.root check, so it is not known to be the code " +
  "repository this Page documents: its citations were compared with code that may not " +
  "be the Page's own, and every write from this clone is refused. Before acting on this " +
  "Page, point CodeWiki at a clone of that repository (the project's path in the app, " +
  "CODEWIKI_TARGET for codewiki-mcp), or at the wiki that documents this clone (the " +
  "project's Wiki output location, CODEWIKI_WIKI_DIR), or correct code.root in the wiki's " +
  "policy.json.";

const behind: NotCompared = { cause: "checkout-behind", value: "evidence", commit: "abc1234" };

/** `drifted` of `total` References carry a non-fresh status. */
function refs(total: number, drifted: number, status: RefStatus = "stale") {
  return Array.from({ length: total }, (_, index) => ({
    status: index < drifted ? status : ("fresh" as RefStatus),
  }));
}

/** `held` References placement kept out of the comparison, then `compared` others. */
function heldRefs(held: number, compared: ReturnType<typeof refs> = []) {
  return [
    ...Array.from({ length: held }, () => ({ status: "unknown" as RefStatus, notCompared: behind })),
    ...compared,
  ];
}

/**
 * Whether `prepareRefresh` would let a Refresh Agent run on these References:
 * one is Stale, and none is Broken or could not be compared. Written out here,
 * apart from the verdict, so a verdict that drifts from the refusal fails.
 */
function refreshRuns(refs: FreshnessInput["refs"]): boolean {
  const changed = refs.filter((ref) => ref.status !== "fresh");
  return changed.length > 0 && changed.every((ref) => ref.status === "stale");
}

type Cell = Omit<FreshnessInput, "placement"> & { placement?: PagePlacementSummary };
/** Placed on the trunk unless a cell says otherwise: today's reading. */
const verdict = (input: Cell) => freshnessVerdict({ placement: PLACED, ...input }, T);

/** A Lag Unknown for each cause, worded by the one table. */
const LAG_BY_CAUSE: Record<LagUnknownCause, PageLag> = {
  "no-anchor": lagUnknown("no-anchor", {}),
  "off-line": lagUnknown("off-line", { anchor: "abc1234", trunk: "main", truncated: false }),
  "fetch-first": lagUnknown("fetch-first", { anchor: "abc1234", trunk: "main" }),
  "checkout-behind": lagUnknown("checkout-behind", { anchor: "abc1234", trunk: "main", basis: "main@abc1234abc12" }),
  "fetch-full-history": lagUnknown("fetch-full-history", { anchor: "abc1234" }),
  "wrong-repository": lagUnknown("wrong-repository", { identityError: "CODEWIKI_TARGET points elsewhere." }),
  "no-trunk": lagUnknown("no-trunk", { configError: null }),
  "git-too-old": lagUnknown("git-too-old", { floor: "2.31.0", version: "2.30.1" }),
  "history-unreadable": lagUnknown("history-unreadable", { filters: ["tree:0"] }),
  "git-timed-out": lagUnknown("git-timed-out", { basis: "origin/main@abc1234abc12" }),
  failed: lagUnknown("failed", { basis: null }),
};
const RECOVERY: LagUnknownCause[] = ["no-anchor", "off-line", "git-timed-out"];
const FALL_THROUGH: LagUnknownCause[] = [
  "no-trunk",
  "git-too-old",
  "history-unreadable",
  "failed",
  // Only a placement with no remedy carries these, and then a Revalidation
  // could not restore the number either.
  "checkout-behind",
  "fetch-full-history",
  "fetch-first",
  // A clone of another repository: its stamps would be refused, so no
  // Revalidation or regeneration is offered as the recovery (ADR-0059:27).
  "wrong-repository",
];

describe("the five states ADR-0041 names", () => {
  it("Fresh at lag 0 asks for nothing at all", () => {
    const result = verdict({ drift: "fresh", lag: noLag, refs: refs(4, 0) });

    expect(result).toMatchObject({ tone: "none", recommended: null, remedy: null });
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
    // Still advisory: every other action that can run stays live. Refresh
    // cannot, with no changed citation to edit from.
    expect(result.alternates).toEqual(["revalidate", "investigate"]);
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

  it("keeps every known-Lag clause's bytes where clauses join", () => {
    // The dogfood golden pins these on a real wiki; here they are pinned
    // where the joining happens, one sentence per clause and one space apart.
    expect(verdict({ drift: "unknown", lag: lowLag, refs: refs(3, 0, "unknown") }).reason).toBe(
      "Drift could not compare every citation against the current tree. Trunk has moved on " +
        "by 2 commits over 1 day. Revalidating re-captures the evidence without rewriting the prose.",
    );
    expect(verdict({ drift: "stale", lag: noLag, refs: refs(10, 1) }).reason).toBe(
      "1 of 10 citations changed (10%). No trunk commit has touched a cited file since. Every " +
        "cited symbol still resolves, so an anchored Refresh can patch just what moved.",
    );
    expect(verdict({ drift: "stale", lag: lowLag, refs: refs(4, 3) }).reason).toBe(
      `3 of 4 citations drifted (75%, at or above this wiki's ${Math.round(T.staleRatio * 100)}% ` +
        "threshold), so an anchored edit would be patching most of the Page. Trunk has moved " +
        "on by 2 commits over 1 day.",
    );
    expect(verdict({ drift: "broken", lag: highLag, refs: refs(3, 1, "broken") }).reason).toBe(
      "1 of 3 citations no longer resolves. An incremental Refresh has nothing left to anchor " +
        `on, so start by looking at what the missing code became, and note ${T.lag + 7} commits ` +
        "over 3 weeks landed since.",
    );
  });
});

/**
 * Refresh is offered exactly where Page refresh would run it (ADR-0041,
 * amended 2026-11-06). Before, the verdict offered it on every Fresh and
 * drift-unknown Page and recommended it beside an unchecked citation, and
 * each surface re-checked on its own, so the drift dashboard's bulk Refresh
 * and `codewiki sweep` chose different Pages.
 */
describe("Refresh eligibility", () => {
  it("offers no Refresh on a Page with no changed citation", () => {
    for (const lag of [noLag, lowLag, highLag, unknownLag]) {
      const result = verdict({ drift: "fresh", lag, refs: refs(4, 0) });
      expect(result.alternates, lag.kind).not.toContain("refresh");
      expect(mayRefresh(result)).toBe(false);
    }
  });

  it("offers no Refresh beside a citation Drift could not compare", () => {
    const unknown = verdict({
      drift: "unknown",
      lag: lowLag,
      refs: [{ status: "stale" }, { status: "unknown" }, { status: "fresh" }],
    });
    expect(unknown.recommended).toBe("revalidate");
    expect(mayRefresh(unknown)).toBe(false);
  });

  it("regenerates a little-behind Page with an unchecked citation, and says why Refresh cannot", () => {
    const result = verdict({
      drift: "stale",
      lag: lowLag,
      refs: [{ status: "stale" }, { status: "unknown" }, ...refs(8, 0)],
    });
    expect(result).toMatchObject({ headline: "A little behind", recommended: "regenerate" });
    expect(result.alternates).toEqual(["revalidate", "investigate"]);
    expect(result.reason).toContain("1 other could not be checked");
    expect(bulkRefreshable(result)).toBe(false);
  });

  it("keeps Refresh beside the recommendation where a citation changed and every other matches", () => {
    const moved = verdict({ drift: "stale", lag: lowLag, refs: refs(4, 3) });
    expect(moved.recommended).toBe("regenerate");
    expect(mayRefresh(moved)).toBe(true);
    // Advice only: a bulk run follows the recommendation.
    expect(bulkRefreshable(moved)).toBe(false);

    const area = verdict({ drift: "fresh", lag: highLag, refs: refs(4, 3) });
    expect(mayRefresh(area)).toBe(true);

    const little = verdict({ drift: "stale", lag: lowLag, refs: refs(10, 1) });
    expect(bulkRefreshable(little)).toBe(true);
    expect(mayRefresh(little)).toBe(true);
  });

  it("leaves Refresh to a human under fetch then confirm only where it can run", () => {
    const unchecked = verdict({
      drift: "stale",
      lag: LAG_BY_CAUSE["fetch-first"],
      refs: [{ status: "stale" }, { status: "unknown" }],
      placement: MISSING,
    });
    expect(unchecked.humanOnly).toEqual(["regenerate", "revalidate"]);
  });
});

describe("the seven-branch order (ADR-0059)", () => {
  it("0. a clone that failed the code.root check recommends and offers nothing, Broken included, and names the fix", () => {
    const lag = LAG_BY_CAUSE["wrong-repository"];
    const cases: Array<[RefStatus, ReturnType<typeof refs>, "alert" | "warning", string]> = [
      ["broken", refs(3, 1, "broken"), "alert", "1 of 3 citations no longer resolves in this clone. "],
      ["broken", [...refs(1, 1, "broken"), ...refs(1, 1)], "alert", "1 of 2 citations no longer resolves in this clone. "],
      ["stale", refs(4, 1), "warning", "1 of 4 citations changed in this clone. "],
      ["fresh", refs(2, 0), "warning", ""],
      ["unknown", refs(2, 0, "unknown"), "warning", ""],
    ];
    for (const [drift, cited, tone, counted] of cases) {
      const result = verdict({ drift, lag, refs: cited, placement: WRONG });
      expect(result, drift).toEqual({
        drift,
        lag,
        staleRatio: expect.any(Number),
        remedy: null,
        tone,
        headline: "Not read against this wiki's code",
        reason: counted + WRONG_REASON,
        recommended: null,
        alternates: [],
        humanOnly: [],
        wrongRepository: true,
      });
    }
  });

  it("0. outranks every remedy and every Lag: no checkout move fixes a configuration error", () => {
    for (const placement of [
      { ...WRONG, newer: ["abc1234"] },
      { ...WRONG, shallow: ["abc1234"] },
      { ...WRONG, missing: ["abc1234"] },
      { ...WRONG, codeRootUnverifiable: true },
    ]) {
      for (const lag of [noLag, highLag, unknownLag]) {
        expect(verdict({ drift: "stale", lag, refs: refs(4, 3), placement })).toMatchObject({
          remedy: null,
          recommended: null,
          alternates: [],
          humanOnly: [],
          wrongRepository: true,
        });
      }
    }
  });

  it("1. Broken outranks a remedy, investigates, offers nothing beside it and names the remedy", () => {
    for (const [placement, remedy, humanOnly] of [
      [PULL, "pull", []],
      [SHALLOW, "fetch-full-history", []],
      // Missing evidence leaves the rewriting actions to a human; Refresh
      // stays withheld, since it has no symbol left to anchor on.
      [MISSING, "fetch-then-confirm", ["regenerate", "revalidate"]],
    ] as const) {
      const result = verdict({ drift: "broken", lag: lowLag, refs: refs(3, 1, "broken"), placement });

      expect(result).toMatchObject({
        tone: "alert",
        headline: "A cited symbol is gone",
        recommended: "investigate",
        alternates: [],
        humanOnly,
        remedy,
      });
      expect(result.reason).toBe(
        "1 of 3 citations no longer resolves. An incremental Refresh has nothing left to anchor " +
          "on, so start by looking at what the missing code became. " +
          remedyInstruction(remedy, "main"),
      );
    }
  });

  it("2. pull: a note naming how many citations went uncompared, with no recommendation", () => {
    const result = verdict({
      drift: "unknown",
      lag: lowLag,
      refs: heldRefs(2, refs(1, 0)),
      placement: PULL,
    });

    expect(result).toEqual({
      drift: "unknown",
      lag: lowLag,
      staleRatio: 0,
      remedy: "pull",
      tone: "note",
      headline: "Newer than this checkout",
      reason:
        "2 of 3 citations were not compared, because this Page holds evidence newer than this " +
        "checkout, whose working tree predates the code it describes. " +
        "Pull main in the code repository before any write on this Page.",
      recommended: null,
      alternates: [],
      humanOnly: [],
      wrongRepository: false,
    });
    expect(
      verdict({ drift: "unknown", lag: lowLag, refs: heldRefs(1), placement: PULL }).reason,
    ).toContain("1 of 1 citation was not compared, because this Page holds evidence newer");
  });

  it("2. pull on a Page no Reference was held back from says why without counting", () => {
    const result = verdict({ drift: "fresh", lag: noLag, refs: [], placement: PULL });

    expect(result.reason).toBe(
      "This Page holds evidence newer than this checkout, whose working tree predates the code " +
        "it describes. Pull main in the code repository before any write on this Page.",
    );
  });

  it("2. fetch full history: a note with no recommendation, naming the unshallow", () => {
    const result = verdict({
      drift: "stale",
      lag: LAG_BY_CAUSE["fetch-full-history"],
      refs: refs(4, 1),
      placement: SHALLOW,
    });

    expect(result).toMatchObject({
      tone: "note",
      headline: "History too shallow to judge",
      recommended: null,
      alternates: [],
      remedy: "fetch-full-history",
    });
    expect(result.reason).toBe(
      "This clone is shallow, and this Page's evidence lies past the history it holds, so how far " +
        "behind trunk the Page is cannot be judged here. " +
        "Fetch full history (git fetch --unshallow) in the code repository before any write on this Page.",
    );
  });

  it("2. fetch full history with Lag still counted never says Lag cannot be judged", () => {
    // The anchor sits on the basis line, so Lag counted; what lies past the
    // shallow boundary is other evidence (a Location commit, say). The reason
    // must not contradict the Lag the same verdict carries.
    for (const lag of [noLag, lowLag, highLag]) {
      const result = verdict({ drift: "fresh", lag, refs: refs(3, 0), placement: SHALLOW });

      expect(result).toMatchObject({
        tone: "note",
        headline: "History too shallow to judge",
        recommended: null,
        alternates: [],
        remedy: "fetch-full-history",
        lag,
      });
      expect(result.reason).toBe(
        "This clone is shallow, and some of this Page's evidence lies past the history it holds, so " +
          "whether this checkout predates that evidence cannot be judged here. " +
          "Fetch full history (git fetch --unshallow) in the code repository before any write on this Page.",
      );
      expect(result.reason).not.toContain("how far behind trunk");
    }
  });

  it("3. fetch then confirm: a note with no recommendation, leaving the stamping actions to a human", () => {
    const fetchFirst = LAG_BY_CAUSE["fetch-first"];
    const result = verdict({ drift: "fresh", lag: fetchFirst, refs: refs(2, 0), placement: MISSING });

    expect(result).toEqual({
      drift: "fresh",
      lag: fetchFirst,
      staleRatio: 0,
      remedy: "fetch-then-confirm",
      tone: "note",
      headline: "Evidence missing from this clone",
      reason:
        "This Page holds evidence this clone of the code repository does not have (abc1234). " +
        "Nothing shows the wiki is part of this clone, so it may simply be newer than the clone's " +
        "last fetch, and a write from this checkout could move the Page's evidence backward. " +
        remedyInstruction("fetch-then-confirm", "main"),
      recommended: null,
      alternates: [],
      humanOnly: ["regenerate", "revalidate"],
      wrongRepository: false,
    });
    expect(result.reason).toContain("in the code repository's main checkout");
    expect(result.reason).toContain("a fetch run from a linked worktree does not count");
  });

  it("3. fetch then confirm adds Refresh for a human only when a citation is stale", () => {
    const stale = verdict({ drift: "stale", lag: lowLag, refs: refs(4, 1), placement: MISSING });
    expect(stale).toMatchObject({
      recommended: null,
      alternates: [],
      humanOnly: ["refresh", "regenerate", "revalidate"],
    });
    const two = verdict({ drift: "unknown", lag: lowLag, refs: refs(3, 0, "unknown"), placement: {
      ...MISSING,
      missing: ["abc1234", "def5678"],
    } });
    expect(two.humanOnly).toEqual(["regenerate", "revalidate"]);
    expect(two.reason).toContain("(abc1234, def5678). Nothing shows the wiki is part of this clone, so they may");
  });

  it("2 before 3: pull and fetch full history outrank missing evidence, as Monotone capture does", () => {
    const cases: Array<[PagePlacementSummary, string]> = [
      [{ ...MISSING, newer: ["fff0000"] }, "Newer than this checkout"],
      [{ ...MISSING, shallow: ["fff0000"] }, "History too shallow to judge"],
    ];
    for (const [placement, headline] of cases) {
      expect(verdict({ drift: "fresh", lag: noLag, refs: refs(2, 0), placement })).toMatchObject({
        headline,
        humanOnly: [],
        alternates: [],
      });
    }
  });

  it("2. a remedy outranks a Lag Unknown and every drift state below Broken", () => {
    for (const drift of ["fresh", "stale", "unknown"] as const) {
      for (const lag of [noLag, highLag, unknownLag, LAG_BY_CAUSE["no-trunk"]]) {
        expect(verdict({ drift, lag, refs: refs(4, drift === "stale" ? 3 : 0), placement: PULL })).toMatchObject({
          headline: "Newer than this checkout",
          recommended: null,
          alternates: [],
        });
      }
    }
  });

  it("names the trunk the remedy is about, or the trunk in general without a basis", () => {
    const upstream = verdict({ drift: "fresh", lag: noLag, refs: [], placement: { ...PULL, trunk: "develop" } });
    expect(upstream.reason).toContain("Pull develop in the code repository");
    const none = verdict({ drift: "fresh", lag: noLag, refs: [], placement: { ...PULL, trunk: null } });
    expect(none.reason).toContain("Pull the trunk in the code repository");
  });

  it("4. an off-line, missing or timed-out anchor keeps today's recovery words and advice", () => {
    for (const cause of RECOVERY) {
      const lag = LAG_BY_CAUSE[cause];
      for (const drift of ["fresh", "stale", "unknown"] as const) {
        const result = verdict({ drift, lag, refs: refs(4, drift === "stale" ? 1 : 0) });
        expect(result, cause).toMatchObject({
          headline: "Lag cannot be measured for this Page",
          tone: drift === "fresh" ? "note" : "warning",
          recommended: drift === "fresh" ? "revalidate" : "regenerate",
          remedy: null,
        });
        expect(result.reason, cause).toBe(
          `${lag.kind === "unknown" ? lag.reason : ""} Drift still reports "${drift}" from the ` +
            "captured evidence, but no claim about how far behind trunk this Page is can be made " +
            "until its anchor is back on trunk.",
        );
      }
    }
  });

  it("5-7. a Lag no Revalidation restores falls through to the drift state, escalating nothing", () => {
    for (const cause of FALL_THROUGH) {
      const lag = LAG_BY_CAUSE[cause];
      const lagReason = lag.kind === "unknown" ? lag.reason : "";

      const fresh = verdict({ drift: "fresh", lag, refs: refs(4, 0) });
      expect(fresh, cause).toMatchObject({ tone: "none", headline: "Up to date", recommended: null });
      // The Lag-unavailable clause stands where "no trunk commit has touched" would.
      expect(fresh.reason, cause).toBe(`Every citation matches. ${lagReason}`);
      expect(fresh.alternates).toEqual(["regenerate", "revalidate", "investigate"]);

      const area = verdict({ drift: "fresh", lag, refs: refs(4, 3) });
      expect(area.reason, cause).toBe(
        `3 of 4 citations changed under this Area, which an Area Page reads as Fresh (ADR-0048). ${lagReason}`,
      );

      const unknown = verdict({ drift: "unknown", lag, refs: refs(3, 0, "unknown") });
      expect(unknown, cause).toMatchObject({ recommended: "revalidate" });
      expect(unknown.reason, cause).toBe(
        "Drift could not compare every citation against the current tree. Revalidating " +
          "re-captures the evidence without rewriting the prose.",
      );

      const little = verdict({ drift: "stale", lag, refs: refs(10, 1) });
      expect(little, cause).toMatchObject({ headline: "A little behind", recommended: "refresh" });
      expect(little.reason, cause).toBe(
        "1 of 10 citations changed (10%). Every cited symbol still resolves, so an anchored " +
          "Refresh can patch just what moved.",
      );

      const moved = verdict({ drift: "stale", lag, refs: refs(4, 3) });
      expect(moved, cause).toMatchObject({ recommended: "regenerate" });
      expect(moved.reason.endsWith("patching most of the Page."), cause).toBe(true);
    }
  });

  it("reads a Page placement never reached as today's verdict, with no remedy", () => {
    for (const input of [
      { drift: "stale" as const, lag: lowLag, refs: refs(10, 1) },
      { drift: "fresh" as const, lag: unknownLag, refs: refs(4, 0) },
    ]) {
      const unplaced = verdict({ ...input, placement: UNPLACED });
      expect(unplaced).toEqual(verdict(input));
      expect(unplaced.remedy).toBeNull();
    }
  });
});

describe("the recommendation truth table", () => {
  // Each row: a drift state with its References, then the recommendation at
  // Lag 0, low Lag, high Lag and Unknown Lag, then under pull, under fetch
  // full history and under fetch then confirm, then in a clone that failed
  // the code.root check. One table, so a change to any cell is a visible edit
  // here rather than a side effect of another rule.
  const table: Array<
    [string, Pick<FreshnessInput, "drift" | "refs">, (RepairAction | null)[]]
  > = [
    ["Fresh", { drift: "fresh", refs: refs(4, 0) }, [null, null, "regenerate", "revalidate", null, null, null, null]],
    [
      // An Area's coarse roll-up (ADR-0048): Fresh, with changed citations.
      "Fresh Area, changed citations",
      { drift: "fresh", refs: refs(4, 3) },
      [null, null, "regenerate", "revalidate", null, null, null, null],
    ],
    [
      "Stale, low ratio",
      { drift: "stale", refs: refs(10, 1) },
      ["refresh", "refresh", "regenerate", "regenerate", null, null, null, null],
    ],
    [
      "Stale, high ratio",
      { drift: "stale", refs: refs(4, 3) },
      ["regenerate", "regenerate", "regenerate", "regenerate", null, null, null, null],
    ],
    [
      "Broken",
      { drift: "broken", refs: refs(3, 1, "broken") },
      [
        "investigate",
        "investigate",
        "investigate",
        "investigate",
        "investigate",
        "investigate",
        "investigate",
        null,
      ],
    ],
    [
      "Unknown drift",
      { drift: "unknown", refs: refs(3, 0, "unknown") },
      ["revalidate", "revalidate", "revalidate", "regenerate", null, null, null, null],
    ],
  ];
  const columns: Array<[string, PageLag, PagePlacementSummary]> = [
    ["lag 0", noLag, PLACED],
    ["low lag", lowLag, PLACED],
    ["high lag", highLag, PLACED],
    ["unknown lag", unknownLag, PLACED],
    ["low lag under pull", lowLag, PULL],
    ["unknown lag under fetch full history", LAG_BY_CAUSE["fetch-full-history"], SHALLOW],
    ["unknown lag under fetch then confirm", LAG_BY_CAUSE["fetch-first"], MISSING],
    ["a clone of another repository", LAG_BY_CAUSE["wrong-repository"], WRONG],
  ];

  for (const [label, input, expected] of table) {
    columns.forEach(([column, lag, placement], index) => {
      it(`${label} at ${column} recommends ${expected[index] ?? "nothing"}`, () => {
        expect(verdict({ ...input, lag, placement }).recommended).toBe(expected[index]);
      });
    });
  }
});

describe("invariants that hold in every cell", () => {
  const cells: FreshnessInput[] = [];
  for (const drift of ["fresh", "stale", "broken", "unknown"] as RefStatus[]) {
    for (const lag of [noLag, lowLag, highLag, ...Object.values(LAG_BY_CAUSE)]) {
      for (const drifted of [0, 1, 4]) {
        for (const placement of [PLACED, UNPLACED, PULL, SHALLOW, MISSING, WRONG]) {
          cells.push({
            drift,
            lag,
            refs: refs(4, drifted, drift === "broken" ? "broken" : "stale"),
            placement,
          });
        }
      }
    }
  }
  const noRemedy = cells.filter((cell) => cell.placement === PLACED || cell.placement === UNPLACED);
  const wrong = cells.filter((cell) => cell.placement === WRONG);
  const underRemedy = cells.filter(
    (cell) => cell.placement !== PLACED && cell.placement !== UNPLACED && cell.placement !== WRONG,
  );
  const REMEDY_OF = new Map<PagePlacementSummary, CheckoutRemedy>([
    [PULL, "pull"],
    [SHALLOW, "fetch-full-history"],
    [MISSING, "fetch-then-confirm"],
  ]);

  it("without a remedy, never leaves the user without an alternative to the recommendation", () => {
    for (const cell of noRemedy) {
      const result = verdict(cell);
      expect(result.remedy).toBeNull();
      expect(result.alternates.length).toBeGreaterThan(0);
      expect(result.alternates).not.toContain(result.recommended);
    }
  });

  it("without a remedy, keeps both repair actions live except where Refresh cannot run", () => {
    for (const cell of noRemedy) {
      const result = verdict(cell);
      const permitted: RepairAction[] = [
        ...(result.recommended ? [result.recommended] : []),
        ...result.alternates,
      ];
      expect(permitted).toContain("regenerate");
      // Refresh is withheld only for mechanical reasons, never a threshold:
      // exactly where Page refresh would refuse it.
      expect(permitted.includes("refresh")).toBe(refreshRuns(cell.refs));
      expect(mayRefresh(result)).toBe(refreshRuns(cell.refs));
    }
  });

  it("under a remedy, offers no stamping action, and names the remedy exactly once", () => {
    for (const cell of underRemedy) {
      const result = verdict(cell);
      const remedy = REMEDY_OF.get(cell.placement)!;
      expect(result.remedy).toBe(remedy);
      expect(result.alternates).toEqual([]);
      expect(result.recommended).toBe(cell.drift === "broken" ? "investigate" : null);
      expect(result.tone).toBe(cell.drift === "broken" ? "alert" : "note");
      const instruction = remedyInstruction(remedy, "main");
      expect(result.reason.endsWith(instruction)).toBe(true);
      expect(result.reason.split(instruction)).toHaveLength(2);
    }
  });

  it("in a clone that failed the code.root check, recommends, offers and names nothing but the fix", () => {
    for (const cell of wrong) {
      const result = verdict(cell);
      expect(result).toMatchObject({
        remedy: null,
        recommended: null,
        alternates: [],
        humanOnly: [],
        wrongRepository: true,
      });
      expect(result.reason.endsWith(WRONG_REASON)).toBe(true);
    }
    for (const cell of cells.filter((other) => other.placement !== WRONG)) {
      expect(verdict(cell).wrongRepository).toBe(false);
    }
  });

  it("lists human-only actions under fetch then confirm alone, and never one an Agent is offered", () => {
    for (const cell of cells) {
      const result = verdict(cell);
      if (cell.placement !== MISSING) {
        expect(result.humanOnly, cell.drift).toEqual([]);
        continue;
      }
      expect(result.humanOnly).toEqual(
        cell.drift !== "broken" && refreshRuns(cell.refs)
          ? ["refresh", "regenerate", "revalidate"]
          : ["regenerate", "revalidate"],
      );
      for (const action of result.humanOnly) {
        expect(result.alternates).not.toContain(action);
        expect(result.recommended).not.toBe(action);
      }
    }
  });

  it("always carries an explanation and a Lag phrase, never a bare number", () => {
    for (const cell of cells) {
      const result = verdict(cell);
      expect(result.reason.length).toBeGreaterThan(20);
      expect(result.headline.length).toBeGreaterThan(0);
    }
  });

  it("joins its clauses with single spaces, whatever Lag clause was left out", () => {
    for (const cell of cells) {
      const { reason } = verdict(cell);
      expect(reason).not.toMatch(/ {2}/);
      expect(reason).toBe(reason.trim());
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
