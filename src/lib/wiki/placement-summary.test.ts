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

  it("names the newer and shallow values as the Page stores them, once each", () => {
    expect(
      summarizePagePlacement(["anchor", "ahead", "ahead", "cut", "side", "gone"], placed, "main"),
    ).toEqual({ trunk: "main", newer: ["ahead"], shallow: ["cut"], incomplete: false });
  });

  it("is incomplete when a value was not placed, or could not be", () => {
    expect(summarizePagePlacement(["anchor", "timed"], placed, "main").incomplete).toBe(true);
    expect(summarizePagePlacement(["anchor", "never-placed"], placed, "main").incomplete).toBe(true);
    expect(summarizePagePlacement([], placed, null)).toEqual({
      trunk: null,
      newer: [],
      shallow: [],
      incomplete: false,
    });
  });
});

describe("checkoutRemedy", () => {
  it("asks for a pull before full history, and for nothing otherwise", () => {
    const summary = (newer: string[], shallow: string[]) => ({
      trunk: "main",
      newer,
      shallow,
      incomplete: false,
    });
    expect(checkoutRemedy(summary(["a"], ["b"]))).toBe("pull");
    expect(checkoutRemedy(summary([], ["b"]))).toBe("fetch-full-history");
    expect(checkoutRemedy(summary([], []))).toBeNull();
    // An absent value in a wiki repository reads as today's off-line one
    // until P5.2 ships the confirmation that resolves it.
    expect(checkoutRemedy(UNPLACED)).toBeNull();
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
});

describe("UNPLACED", () => {
  it("is incomplete, carries no remedy, and cannot be mutated by a consumer", () => {
    expect(UNPLACED).toEqual({ trunk: null, newer: [], shallow: [], incomplete: true });
    expect(Object.isFrozen(UNPLACED) && Object.isFrozen(UNPLACED.newer)).toBe(true);
  });
});
