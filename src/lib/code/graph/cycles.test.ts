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

describe("findImportCycles work bounds", () => {
  /**
   * `n` files in a ring, each importing the next `degree` files — the dense,
   * hub-shaped space that made the old single-pass depth-5 DFS explode — with
   * every even/odd neighbour pair also importing back, so short cycles abound.
   */
  function denseRing(n: number, degree: number): ImportEdge[] {
    const id = (i: number) => `n${String(i).padStart(String(n).length, "0")}`;
    const edges: ImportEdge[] = [];
    for (let i = 0; i < n; i++) {
      for (let d = 1; d <= degree; d++) edges.push(e(id(i), id((i + d) % n)));
    }
    for (let i = 0; i + 1 < n; i += 2) edges.push(e(id(i + 1), id(i)));
    return edges;
  }

  it("stops as soon as the limit is met instead of searching the full depth", () => {
    // Every pair (n0,n1), (n2,n3)… is a 2-cycle, so the shallowest pass alone
    // more than fills the limit. Enumerating the whole depth-5 space of this
    // graph first — what the old implementation did — takes ~1.5s; the
    // iteratively-deepened search answers from the depth-2 pass in single-digit
    // milliseconds. The threshold is deliberately loose; it only has to be well
    // under the cost of the full enumeration.
    const edges = denseRing(4000, 6);
    const started = performance.now();
    const cycles = findImportCycles(edges);
    const elapsed = performance.now() - started;

    expect(cycles).toHaveLength(20);
    for (const c of cycles) expect(c).toHaveLength(2);
    expect(elapsed).toBeLessThan(300);
  });

  it("maxExpansions truncates to the last fully-searched depth, never mid-pass", () => {
    // A 2-cycle and a 3-cycle. The depth-2 pass costs 8 edge expansions and
    // finds only the 2-cycle; a budget of exactly that lets it complete and
    // then starves the depth-3 pass, so the 3-cycle is not reported.
    const edges = [
      e("a", "b"),
      e("b", "a"),
      e("m", "n"),
      e("n", "o"),
      e("o", "m"),
    ];
    expect(findImportCycles(edges, { maxExpansions: 8 })).toEqual([["a", "b"]]);
    // An ample budget is invisible: the full shortest-first answer comes back.
    expect(findImportCycles(edges, { maxExpansions: 1_000 })).toEqual([
      ["a", "b"],
      ["m", "n", "o"],
    ]);
  });
});
