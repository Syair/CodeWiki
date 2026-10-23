import { describe, expect, it } from "vitest";
import {
  checkoutRemedy,
  NO_MAIN_CHECKOUT_FETCH,
  placedSha,
  remedyInstruction,
  summarizePagePlacement,
  UNPLACED,
  type Placement,
} from "./placement-summary";

const full = "a".repeat(40);

/** A clone that passed its code.root check, or had none to pass. */
const CLONE = { codeRootUnverifiable: false, wrongRepository: false };

describe("placedSha", () => {
  it("hands git only the full sha of a value in the clone, never the stored one", () => {
    expect(placedSha({ class: "line", full, line: "tracking" })).toBe(full);
    expect(placedSha({ class: "newer", full, line: "local" })).toBe(full);
    expect(placedSha({ class: "off-line", full })).toBe(full);
    for (const placement of [
      { class: "absent", proof: "in-repo" },
      { class: "absent", proof: "wiki-repository" },
      { class: "shallow" },
      { class: "unknown", cause: "ambiguous" },
    ] satisfies Placement[]) {
      expect(placedSha(placement)).toBeNull();
    }
  });
});

describe("summarizePagePlacement", () => {
  const placed = new Map<string, Placement>([
    ["anchor", { class: "line", full, line: "tracking" }],
    ["ahead", { class: "newer", full, line: "tracking" }],
    ["cut", { class: "shallow" }],
    ["gone", { class: "absent", proof: "wiki-repository" }],
    ["side", { class: "off-line", full }],
    ["timed", { class: "unknown", cause: "git-timed-out" }],
  ]);

  it("names the newer, shallow and missing values as the Page stores them, once each", () => {
    expect(
      summarizePagePlacement(
        ["anchor", "ahead", "ahead", "cut", "side", "gone", "gone"],
        placed,
        "main",
        CLONE,
      ),
    ).toEqual({
      trunk: "main",
      newer: ["ahead"],
      shallow: ["cut"],
      missing: ["gone"],
      incomplete: false,
      codeRootUnverifiable: false,
      wrongRepository: false,
    });
  });

  it("carries the clone's code.root state, and counts a mis-pointed clone's values unplaced", () => {
    const wrong = new Map<string, Placement>([
      ["anchor", { class: "unknown", cause: "wrong-repository" }],
    ]);
    expect(
      summarizePagePlacement(["anchor"], placed, "main", { ...CLONE, codeRootUnverifiable: true }),
    ).toMatchObject({ codeRootUnverifiable: true, wrongRepository: false });
    // No remedy of its own: the clone's one configuration error names the fix.
    expect(
      summarizePagePlacement(["anchor"], wrong, "main", { ...CLONE, wrongRepository: true }),
    ).toEqual({
      trunk: "main",
      newer: [],
      shallow: [],
      missing: [],
      incomplete: true,
      codeRootUnverifiable: false,
      wrongRepository: true,
    });
  });

  it("lists as missing only what a wiki repository lacks, never what an in-repo clone proves off-trunk", () => {
    const absent = new Map<string, Placement>([
      ["proven", { class: "absent", proof: "in-repo" }],
      ["unfetched", { class: "absent", proof: "wiki-repository" }],
    ]);
    expect(summarizePagePlacement(["proven", "unfetched"], absent, "main", CLONE).missing).toEqual([
      "unfetched",
    ]);
    expect(summarizePagePlacement(["proven"], absent, "main", CLONE).missing).toEqual([]);
  });

  it("is incomplete when a value was not placed, or could not be", () => {
    expect(summarizePagePlacement(["anchor", "timed"], placed, "main", CLONE).incomplete).toBe(true);
    expect(
      summarizePagePlacement(["anchor", "never-placed"], placed, "main", CLONE).incomplete,
    ).toBe(true);
    expect(summarizePagePlacement([], placed, null, CLONE)).toEqual({
      trunk: null,
      newer: [],
      shallow: [],
      missing: [],
      incomplete: false,
      codeRootUnverifiable: false,
      wrongRepository: false,
    });
  });
});

describe("checkoutRemedy", () => {
  const summary = (
    newer: string[],
    shallow: string[],
    missing: string[] = [],
    codeRootUnverifiable = false,
    wrongRepository = false,
  ) => ({
    trunk: "main",
    newer,
    shallow,
    missing,
    incomplete: false,
    codeRootUnverifiable,
    wrongRepository,
  });

  it("asks for a pull before full history, and for nothing otherwise", () => {
    expect(checkoutRemedy(summary(["a"], ["b"]))).toBe("pull");
    expect(checkoutRemedy(summary([], ["b"]))).toBe("fetch-full-history");
    expect(checkoutRemedy(summary([], []))).toBeNull();
    expect(checkoutRemedy(UNPLACED)).toBeNull();
  });

  it("asks for a fetch and a confirmation last, in Monotone capture's order", () => {
    expect(checkoutRemedy(summary([], [], ["c"]))).toBe("fetch-then-confirm");
    expect(checkoutRemedy(summary([], ["b"], ["c"]))).toBe("fetch-full-history");
    expect(checkoutRemedy(summary(["a"], [], ["c"]))).toBe("pull");
    expect(checkoutRemedy(summary(["a"], ["b"], ["c"]))).toBe("pull");
  });

  it("asks a shallow clone that cannot verify code.root for full history, after a pull (ADR-0059:74)", () => {
    expect(checkoutRemedy(summary([], [], [], true))).toBe("fetch-full-history");
    expect(checkoutRemedy(summary([], [], ["c"], true))).toBe("fetch-full-history");
    expect(checkoutRemedy(summary(["a"], [], [], true))).toBe("pull");
  });

  it("names none in a clone that failed the code.root check: the fix is configuration", () => {
    // A wrong-repository clone places every value unknown, so its summary
    // lists none; even one that did would name no remedy of its own.
    expect(checkoutRemedy(summary([], [], [], false, true))).toBeNull();
    expect(checkoutRemedy(summary(["a"], ["b"], ["c"], false, true))).toBeNull();
  });
});

describe("remedyInstruction", () => {
  it("names the trunk to pull, and the command that fetches full history", () => {
    expect(remedyInstruction("pull", "develop")).toBe(
      "Pull develop in the code repository before any write on this Page.",
    );
    expect(remedyInstruction("pull", null)).toContain("Pull the trunk");
    expect(remedyInstruction("fetch-full-history", "main")).toBe(
      "Fetch full history (git fetch --unshallow) in the code repository before any write on this Page.",
    );
  });

  it("sends the fetch before a confirmation to the main checkout, never a linked worktree", () => {
    // Or through the common dir, where the clone has no main checkout (a bare
    // repository with worktrees, a separate git dir): the user's decision of
    // 2026-09-25, which a static text words for every layout at once.
    // The fetch names the trunk's remote: a bare `git fetch` in a fork, or on
    // a branch tracking another remote, records nothing a confirmation counts.
    expect(remedyInstruction("fetch-then-confirm", "develop")).toBe(
      "Fetch the remote that holds develop in the code repository's main checkout (git fetch " +
        "<remote>, or git --git-dir=<git common dir> fetch <remote> where it has none; a fetch " +
        "run from a linked worktree does not count), then have a human confirm in CodeWiki " +
        "that the missing evidence was never on develop, before any write on this Page.",
    );
    expect(remedyInstruction("fetch-then-confirm", "develop")).toContain(NO_MAIN_CHECKOUT_FETCH);
    expect(remedyInstruction("fetch-then-confirm", null)).toContain("never on the trunk");
  });
});

describe("UNPLACED", () => {
  it("is incomplete, carries no remedy, and cannot be mutated by a consumer", () => {
    expect(UNPLACED).toEqual({
      trunk: null,
      newer: [],
      shallow: [],
      missing: [],
      incomplete: true,
      codeRootUnverifiable: false,
      wrongRepository: false,
    });
    expect(Object.isFrozen(UNPLACED) && Object.isFrozen(UNPLACED.newer)).toBe(true);
    expect(Object.isFrozen(UNPLACED.missing)).toBe(true);
  });
});
