import { describe, expect, it } from "vitest";
import { rankBridges } from "./bridges";
import { rankLoadBearing } from "./god-nodes";
import type { ImportEdge } from "./imports";

const e = (from: string, to: string, weight = 1): ImportEdge => ({ from, to, weight });

/** Every ordered pair within `files` imports the next — a dense clique. */
const clique = (files: string[]): ImportEdge[] =>
  files.flatMap((a, i) => files.slice(i + 1).map((b) => e(a, b)));

describe("rankBridges", () => {
  it("keeps scores tied to the graph and its sources, returning fresh names and values", () => {
    const nodes = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const edges = [e("a.ts", "b.ts"), e("b.ts", "c.ts"), e("c.ts", "d.ts")];
    const first = rankBridges(nodes, edges, { limit: 1 });
    first.bridges[0].betweenness = 0;
    expect(rankBridges(nodes, edges).bridges.map((b) => b.betweenness)).toEqual([2 / 3, 2 / 3]);
    expect(rankBridges(nodes, edges, { maxSources: 2 }).bridges.map((b) => b.betweenness)).toEqual([1, 1 / 3]);

    nodes[1] = "bb.ts";
    edges[0].to = "bb.ts";
    edges[1].from = "bb.ts";
    expect(rankBridges(nodes, edges).bridges.map((b) => b.file)).toEqual(["bb.ts", "c.ts"]);
    edges[2].from = "bb.ts";
    expect(rankBridges(nodes, edges).bridges).toEqual([{ file: "bb.ts", degree: 3, betweenness: 1 }]);
  });

  it("matches hand-computed betweenness on a path", () => {
    // a — b — c — d: b is on (a,c) and (a,d), 2 of the 3 pairs among {a,c,d}.
    const nodes = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const edges = [e("a.ts", "b.ts"), e("b.ts", "c.ts"), e("c.ts", "d.ts")];
    const { bridges, approximate } = rankBridges(nodes, edges);
    expect(approximate).toBe(false);
    expect(bridges.map((b) => b.file)).toEqual(["b.ts", "c.ts"]);
    expect(bridges[0].betweenness).toBeCloseTo(2 / 3);
    expect(bridges[0].degree).toBe(2);
  });

  it("splits credit evenly between equal shortest paths", () => {
    // Square a — b — d, a — c — d: b and c each carry half of the (a,d) pair.
    const nodes = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const edges = [e("a.ts", "b.ts"), e("b.ts", "d.ts"), e("a.ts", "c.ts"), e("c.ts", "d.ts")];
    const { bridges } = rankBridges(nodes, edges);
    const byFile = new Map(bridges.map((b) => [b.file, b.betweenness]));
    for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) expect(byFile.get(f)).toBeCloseTo(1 / 6);
  });

  it("ranks a low-degree seam above the high-degree members it joins", () => {
    // Two dense regions joined only through `seam.ts`. Degree ranks the clique
    // members first; betweenness ranks the seam first — the point of a second ranking.
    const left = ["l1.ts", "l2.ts", "l3.ts", "l4.ts", "l5.ts"];
    const right = ["r1.ts", "r2.ts", "r3.ts", "r4.ts", "r5.ts"];
    const nodes = [...left, ...right, "seam.ts"];
    const edges = [...clique(left), ...clique(right), e("l1.ts", "seam.ts"), e("r1.ts", "seam.ts")];

    expect(rankLoadBearing(nodes, edges, { limit: 1 })[0].file).not.toBe("seam.ts");
    const { bridges } = rankBridges(nodes, edges, { limit: 3 });
    expect(bridges[0]).toMatchObject({ file: "seam.ts", degree: 2 });
    // The two attachment points come next; interior clique members carry nothing.
    expect(bridges.slice(1).map((b) => b.file)).toEqual(["l1.ts", "r1.ts"]);
  });

  it("drops barrels so a re-export hub is not mistaken for a bridge", () => {
    const nodes = ["a.ts", "b.ts", "src/index.ts", "c.ts", "d.ts"];
    const edges = [
      e("a.ts", "src/index.ts"),
      e("b.ts", "src/index.ts"),
      e("src/index.ts", "c.ts"),
      e("src/index.ts", "d.ts"),
    ];
    expect(rankBridges(nodes, edges).bridges).toEqual([]);
  });

  it("honors extra exclude patterns", () => {
    const nodes = ["a.ts", "hub.gen.ts", "b.ts"];
    const edges = [e("a.ts", "hub.gen.ts"), e("hub.gen.ts", "b.ts")];
    expect(rankBridges(nodes, edges).bridges.map((b) => b.file)).toEqual(["hub.gen.ts"]);
    expect(rankBridges(nodes, edges, { exclude: [/\.gen\.ts$/] }).bridges).toEqual([]);
  });

  it("ignores direction, self-loops, duplicate edges and edges to unknown files", () => {
    const nodes = ["a.ts", "b.ts", "c.ts"];
    const edges = [
      e("b.ts", "a.ts"),
      e("a.ts", "b.ts", 3),
      e("c.ts", "b.ts"),
      e("b.ts", "b.ts"),
      e("b.ts", "ghost.ts"),
    ];
    const { bridges } = rankBridges(nodes, edges);
    expect(bridges).toEqual([{ file: "b.ts", betweenness: 1, degree: 2 }]);
  });

  it("samples sources deterministically above maxSources and says so", () => {
    const left = ["l1.ts", "l2.ts", "l3.ts", "l4.ts"];
    const right = ["r1.ts", "r2.ts", "r3.ts", "r4.ts"];
    const nodes = [...left, ...right, "seam.ts"];
    const edges = [...clique(left), ...clique(right), e("l1.ts", "seam.ts"), e("r1.ts", "seam.ts")];
    const first = rankBridges(nodes, edges, { maxSources: 4 });
    expect(first.approximate).toBe(true);
    expect(rankBridges(nodes, edges, { maxSources: 4 })).toEqual(first);
    expect(first.bridges[0].file).toBe("seam.ts");
  });

  it("returns nothing for a graph with no paths", () => {
    expect(rankBridges([], []).bridges).toEqual([]);
    expect(rankBridges(["a.ts", "b.ts"], [e("a.ts", "b.ts")]).bridges).toEqual([]);
  });
});
