import { describe, expect, it } from "vitest";
import {
  checkoutRemedy,
  placedSha,
  remedyInstruction,
  summarizePagePlacement,
  UNPLACED,
  type Placement,
} from "./placement-summary";

const full = "a".repeat(40);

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
      ),
    ).toEqual({
      trunk: "main",
      newer: ["ahead"],
      shallow: ["cut"],
      missing: ["gone"],
      incomplete: false,
    });
  });

  it("lists as missing only what a wiki repository lacks, never what an in-repo clone proves off-trunk", () => {
    const absent = new Map<string, Placement>([
      ["proven", { class: "absent", proof: "in-repo" }],
      ["unfetched", { class: "absent", proof: "wiki-repository" }],
    ]);
    expect(summarizePagePlacement(["proven", "unfetched"], absent, "main").missing).toEqual([
      "unfetched",
    ]);
    expect(summarizePagePlacement(["proven"], absent, "main").missing).toEqual([]);
  });

  it("is incomplete when a value was not placed, or could not be", () => {
    expect(summarizePagePlacement(["anchor", "timed"], placed, "main").incomplete).toBe(true);
    expect(summarizePagePlacement(["anchor", "never-placed"], placed, "main").incomplete).toBe(true);
    expect(summarizePagePlacement([], placed, null)).toEqual({
      trunk: null,
      newer: [],
      shallow: [],
      missing: [],
      incomplete: false,
    });
  });
});

describe("checkoutRemedy", () => {
  const summary = (newer: string[], shallow: string[], missing: string[] = []) => ({
    trunk: "main",
    newer,
    shallow,
    missing,
    incomplete: false,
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
    expect(remedyInstruction("fetch-then-confirm", "develop")).toBe(
      "Fetch the code repository in its main checkout (git fetch; a fetch run from a linked " +
        "worktree does not count), then have a human confirm in CodeWiki that the missing " +
        "evidence was never on develop, before any write on this Page.",
    );
    expect(remedyInstruction("fetch-then-confirm", null)).toContain("never on the trunk");
  });
});

describe("UNPLACED", () => {
  it("is incomplete, carries no remedy, and cannot be mutated by a consumer", () => {
    expect(UNPLACED).toEqual({ trunk: null, newer: [], shallow: [], missing: [], incomplete: true });
    expect(Object.isFrozen(UNPLACED) && Object.isFrozen(UNPLACED.newer)).toBe(true);
    expect(Object.isFrozen(UNPLACED.missing)).toBe(true);
  });
});
