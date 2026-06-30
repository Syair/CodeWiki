import { describe, expect, it } from "vitest";
import { findImportCycles } from "./cycles";
import type { ImportEdge } from "./imports";

const e = (from: string, to: string, weight = 1): ImportEdge => ({ from, to, weight });

describe("findImportCycles", () => {
  it("finds a 3-cycle exactly once, normalized to its smallest file", () => {
    // Given in a non-minimal rotation; output must still start at "a".
    const edges = [e("b", "c"), e("c", "a"), e("a", "b")];
    expect(findImportCycles(edges)).toEqual([["a", "b", "c"]]);
  });

  it("returns [] for an acyclic graph", () => {
    expect(findImportCycles([e("a", "b"), e("b", "c"), e("a", "c")])).toEqual([]);
  });

  it("detects a 2-cycle (mutual import)", () => {
    expect(findImportCycles([e("a", "b"), e("b", "a")])).toEqual([["a", "b"]]);
  });

  it("excludes cycles longer than maxLength", () => {
    // 6-file ring: a→b→c→d→f→g→a (only cycle present).
    const ring = ["a", "b", "c", "d", "f", "g"];
    const edges = ring.map((n, i) => e(n, ring[(i + 1) % ring.length]));
    expect(findImportCycles(edges, { maxLength: 5 })).toEqual([]);
    expect(findImportCycles(edges, { maxLength: 6 })).toEqual([ring]);
  });

  it("ignores self-loops but still finds real cycles", () => {
    const edges = [e("a", "a"), e("a", "b"), e("b", "a")];
    expect(findImportCycles(edges)).toEqual([["a", "b"]]);
  });

  it("sorts shortest-first and is deterministic", () => {
    // A 2-cycle (a,b) and a separate 3-cycle (m,n,o).
    const edges = [
      e("a", "b"),
      e("b", "a"),
      e("m", "n"),
      e("n", "o"),
      e("o", "m"),
    ];
    const cycles = findImportCycles(edges);
    expect(cycles).toEqual([
      ["a", "b"],
      ["m", "n", "o"],
    ]);
    expect(findImportCycles(edges)).toEqual(cycles); // stable across runs
  });

  it("respects the limit", () => {
    // Two independent 2-cycles; ask for one.
    const edges = [e("a", "b"), e("b", "a"), e("c", "d"), e("d", "c")];
    expect(findImportCycles(edges, { limit: 1 })).toEqual([["a", "b"]]);
  });
});
