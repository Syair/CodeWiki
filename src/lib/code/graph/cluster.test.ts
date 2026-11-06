import Graph from "graphology";
import { describe, expect, it } from "vitest";
import { cohesion, connectedComponents, defaultMaxAreas, partitionFiles, type PartitionStats } from "./cluster";
import type { ImportEdge } from "./imports";

/** A fully-connected clique of `n` files, plus the edges to wire it. */
function clique(prefix: string, n: number, w = 5): { nodes: string[]; edges: ImportEdge[] } {
  const nodes = Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const edges: ImportEdge[] = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) edges.push({ from: nodes[i], to: nodes[j], weight: w });
  return { nodes, edges };
}

/** Two fully-connected triangles joined by a single weak bridge edge. */
function twoTriangles(): { nodes: string[]; edges: ImportEdge[] } {
  const nodes = ["a1", "a2", "a3", "b1", "b2", "b3"];
  const e = (from: string, to: string, weight: number): ImportEdge => ({ from, to, weight });
  const edges = [
    e("a1", "a2", 5), e("a2", "a3", 5), e("a1", "a3", 5),
    e("b1", "b2", 5), e("b2", "b3", 5), e("b1", "b3", 5),
    e("a1", "b1", 1), // weak bridge
  ];
  return { nodes, edges };
}

/**
 * One dominant region of four tightly-coupled triangles plus eight weakly-chained
 * filler triangles. The whole-graph Louvain pass lumps the dominant region into a
 * single 12-file community (a strict subset of the 36-file graph, well over the
 * 0.25 fraction); inducing that community and re-running splits it back into its
 * four triangles. This is the hierarchical structure the split guardrail targets.
 */
function dominantRegion(): { nodes: string[]; edges: ImportEdge[]; dFiles: string[] } {
  const e = (from: string, to: string, weight: number): ImportEdge => ({ from, to, weight });
  const tri = (p: string) => {
    const n = [`${p}a`, `${p}b`, `${p}c`];
    return { n, ed: [e(n[0], n[1], 5), e(n[1], n[2], 5), e(n[0], n[2], 5)] };
  };
  const nodes: string[] = [];
  const edges: ImportEdge[] = [];
  const d: string[][] = [];
  for (let k = 0; k < 4; k++) {
    const t = tri(`d${k}_`);
    nodes.push(...t.n);
    edges.push(...t.ed);
    d.push(t.n);
  }
  // Couple every dominant triangle to the next two — strong enough to merge them.
  for (let k = 0; k < 4; k++)
    for (const j of [k + 1, k + 2])
      if (j < 4) {
        edges.push(e(d[k][2], d[j][0], 5));
        edges.push(e(d[k][1], d[j][1], 5));
      }
  let prev = "d0_a";
  for (let f = 0; f < 8; f++) {
    const t = tri(`f${f}_`);
    nodes.push(...t.n);
    edges.push(...t.ed);
    edges.push(e(prev, t.n[0], 1)); // weak chain so filler stays attached but separate
    prev = t.n[1];
  }
  return { nodes, edges, dFiles: nodes.filter((n) => n.startsWith("d")).sort() };
}

describe("partitionFiles", () => {
  it("separates two densely-connected groups into two Areas", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles(nodes, edges, { minClusterSize: 3, maxAreas: 12 });
    expect(areas).toHaveLength(2);
    for (const a of areas) expect(a.files).toHaveLength(3);
    // Each Area's files all share the same prefix (a* together, b* together).
    for (const a of areas) {
      const prefixes = new Set(a.files.map((f) => f[0]));
      expect(prefixes.size).toBe(1);
    }
  });

  it("folds an isolated/tiny community into a real Area", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles([...nodes, "orphan"], edges, { minClusterSize: 3 });
    expect(areas).toHaveLength(2); // orphan absorbed, not its own Area
    const all = areas.flatMap((a) => a.files);
    expect(all).toContain("orphan");
    expect(all).toHaveLength(7);
  });

  it("caps the number of Areas by merging the smallest down", () => {
    const { nodes, edges } = twoTriangles();
    // Add a third group so raw Louvain would find 3; cap to 2.
    const extra: ImportEdge[] = [
      { from: "c1", to: "c2", weight: 5 },
      { from: "c2", to: "c3", weight: 5 },
      { from: "c1", to: "c3", weight: 5 },
      { from: "b3", to: "c1", weight: 1 },
    ];
    const areas = partitionFiles(
      [...nodes, "c1", "c2", "c3"],
      [...edges, ...extra],
      { minClusterSize: 3, maxAreas: 2 },
    );
    expect(areas).toHaveLength(2);
    expect(areas.flatMap((a) => a.files)).toHaveLength(9);
  });

  it("ids are stable and sorted largest-first", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles([...nodes, "orphan"], edges, { minClusterSize: 3 });
    expect(areas.map((a) => a.id)).toEqual([0, 1]);
    expect(areas[0].files.length).toBeGreaterThanOrEqual(areas[1].files.length);
  });

  it("is deterministic across runs (seeded)", () => {
    const { nodes, edges } = twoTriangles();
    const a = partitionFiles(nodes, edges);
    const b = partitionFiles(nodes, edges);
    expect(a).toEqual(b);
  });

  it("splits an over-large community the top-level pass lumped together", () => {
    const { nodes, edges, dFiles } = dominantRegion();

    // Split disabled (oversizeFraction 1 → no community can exceed the whole graph):
    // the dominant region survives as one 12-file Area.
    const off = partitionFiles(nodes, edges, { minClusterSize: 3, maxAreas: 99, oversizeFraction: 1 });
    const dominant = off.find((a) => a.files.length === 12);
    expect(dominant).toBeDefined();
    expect(dominant!.files.slice().sort()).toEqual(dFiles);

    // Split enabled (defaults: oversizeFraction 0.25, minSplitSize 10): the 12-file
    // community is subdivided — its files now span several Areas, none holds all 12.
    const on = partitionFiles(nodes, edges, { minClusterSize: 3, maxAreas: 99 });
    const areasWithD = on.filter((a) => a.files.some((f) => f.startsWith("d")));
    expect(areasWithD.length).toBeGreaterThan(1);
    expect(on.some((a) => dFiles.every((f) => a.files.includes(f)))).toBe(false);
    // No files lost or duplicated by splitting.
    expect(on.flatMap((a) => a.files).sort()).toEqual(nodes.slice().sort());
  });

  it("split partition is deterministic across runs", () => {
    const { nodes, edges } = dominantRegion();
    expect(partitionFiles(nodes, edges)).toEqual(partitionFiles(nodes, edges));
  });

  it("leaves a balanced graph unchanged whether or not splitting is enabled", () => {
    const { nodes, edges } = twoTriangles();
    const off = partitionFiles(nodes, edges, { minClusterSize: 3, oversizeFraction: 1 });
    const on = partitionFiles(nodes, edges, { minClusterSize: 3 });
    expect(on).toEqual(off);
    expect(on).toHaveLength(2);
  });

  it("still enforces maxAreas after splitting an over-large community", () => {
    const { nodes, edges } = dominantRegion();
    const areas = partitionFiles(nodes, edges, { minClusterSize: 3, maxAreas: 5 });
    expect(areas.length).toBeLessThanOrEqual(5);
    expect(areas.flatMap((a) => a.files).sort()).toEqual(nodes.slice().sort());
  });

  it("splits a large low-cohesion community even when it isn't oversized", () => {
    const { nodes, edges, dFiles } = dominantRegion();
    // Oversize disabled (fraction 1); only the cohesion trigger can fire. The
    // dominant region's density (~0.33) is below the test threshold, so it is
    // treated as incoherent and re-partitioned.
    const areas = partitionFiles(nodes, edges, {
      minClusterSize: 3,
      maxAreas: 99,
      oversizeFraction: 1,
      minCohesion: 0.9,
      minCohesionSize: 5,
    });
    const areasWithD = areas.filter((a) => a.files.some((f) => f.startsWith("d")));
    expect(areasWithD.length).toBeGreaterThan(1);
    expect(areas.some((a) => dFiles.every((f) => a.files.includes(f)))).toBe(false);
    expect(areas.flatMap((a) => a.files).sort()).toEqual(nodes.slice().sort());
  });

  it("does not split a large high-cohesion community on cohesion grounds", () => {
    // A 12-file clique (cohesion 1.0) plus a small separate group. With oversize
    // disabled and the default cohesion threshold, the clique stays one Area.
    const big = clique("k", 12);
    const small = clique("z", 4);
    const nodes = [...big.nodes, ...small.nodes];
    const edges = [...big.edges, ...small.edges, { from: "k0", to: "z0", weight: 1 }];
    const areas = partitionFiles(nodes, edges, {
      minClusterSize: 3,
      maxAreas: 99,
      oversizeFraction: 1,
    });
    expect(areas.find((a) => a.files.length === 12)?.files).toEqual(big.nodes.slice().sort());
  });

  it("handles an empty repo and an edgeless repo", () => {
    expect(partitionFiles([], [])).toEqual([]);
    const areas = partitionFiles(["x", "y"], [], { minClusterSize: 3 });
    // No edges → folded into a single Area by the tiny-merge fallback.
    expect(areas).toHaveLength(1);
    expect(areas[0].files).toEqual(["x", "y"]);
  });

  it("updates the tiny-community index incrementally at singleton scale", () => {
    const nodes = Array.from({ length: 3000 }, (_, i) => `singleton-${i}`);
    const stats: PartitionStats = {
      tinyIndexBuilds: 0,
      tinyMembershipUpdates: 0,
      tinyMerges: 0,
    };
    const areas = partitionFiles(nodes, [], {
      minClusterSize: 3,
      maxAreas: 1,
      stats,
    });
    expect(areas).toHaveLength(1);
    expect(areas[0].files).toHaveLength(nodes.length);
    // The old implementation rebuilt the inverse for every singleton merge;
    // one initial index plus O(n) membership moves is the intended bound.
    expect(stats.tinyIndexBuilds).toBe(1);
    expect(stats.tinyMerges).toBeLessThan(nodes.length);
    expect(stats.tinyMembershipUpdates).toBeLessThan(nodes.length * 3);
  });
});

describe("cohesion", () => {
  /** Build an undirected graph from nodes + (unweighted) edges. */
  function graphOf(nodes: string[], edges: [string, string][]): Graph {
    const g = new Graph({ type: "undirected" });
    for (const n of nodes) g.addNode(n);
    for (const [a, b] of edges) g.addEdge(a, b, { weight: 1 });
    return g;
  }

  it("is 1 for a fully-connected set and for sets of fewer than two files", () => {
    const g = graphOf(["a", "b", "c"], [["a", "b"], ["b", "c"], ["a", "c"]]);
    expect(cohesion(g, ["a", "b", "c"])).toBe(1); // 3 internal / 3 possible
    expect(cohesion(g, ["a"])).toBe(1);
    expect(cohesion(g, [])).toBe(1);
  });

  it("is the internal-edge density for a partly-connected set", () => {
    // Path a-b-c-d: 3 internal edges, 6 possible → 0.5.
    const g = graphOf(["a", "b", "c", "d"], [["a", "b"], ["b", "c"], ["c", "d"]]);
    expect(cohesion(g, ["a", "b", "c", "d"])).toBe(0.5);
  });

  it("counts only edges with both endpoints inside the set", () => {
    // Triangle a-b-c plus an edge a-x leaving the set; x must not count.
    const g = graphOf(
      ["a", "b", "c", "x"],
      [["a", "b"], ["b", "c"], ["a", "c"], ["a", "x"]],
    );
    expect(cohesion(g, ["a", "b", "c"])).toBe(1);
  });

  it("reads member-incident edges only, never the whole graph", () => {
    // The set is a triangle; the rest of the graph is a far larger clique the
    // scan must never touch (it is re-checked on every recursion level, so a
    // whole-graph scan here made the partition superlinear in file count).
    const far = clique("far", 40, 1);
    const g = graphOf(
      ["a", "b", "c", ...far.nodes],
      [
        ["a", "b"],
        ["b", "c"],
        ["a", "c"],
        ...far.edges.map((e): [string, string] => [e.from, e.to]),
      ],
    );

    let wholeGraphScans = 0;
    const scoped = g.forEachEdge.bind(g);
    (g as unknown as { forEachEdge: (...args: unknown[]) => unknown }).forEachEdge = (
      ...args: unknown[]
    ) => {
      // The whole-graph overload takes the callback first; the node-scoped one
      // takes the node.
      if (typeof args[0] === "function") wholeGraphScans++;
      return (scoped as unknown as (...a: unknown[]) => unknown)(...args);
    };

    expect(cohesion(g, ["a", "b", "c"])).toBe(1);
    expect(wholeGraphScans).toBe(0);
  });

  it("ignores files that aren't nodes of the graph", () => {
    const g = graphOf(["a", "b"], [["a", "b"]]);
    expect(cohesion(g, ["a", "b", "ghost"])).toBeCloseTo(1 / 3);
  });
});

describe("defaultMaxAreas", () => {
  it("keeps the historical cap of 12 for small repos", () => {
    expect(defaultMaxAreas(0)).toBe(12);
    expect(defaultMaxAreas(80)).toBe(12);
    expect(defaultMaxAreas(144)).toBe(12);
  });

  it("tracks ~one Area per dozen files in the middle band", () => {
    expect(defaultMaxAreas(300)).toBe(25);
    expect(defaultMaxAreas(240)).toBe(20);
  });

  it("clamps to the fragmentation backstop of 64", () => {
    expect(defaultMaxAreas(741)).toBe(62);
    expect(defaultMaxAreas(768)).toBe(64);
    expect(defaultMaxAreas(50_000)).toBe(64);
  });
});

describe("connectedComponents", () => {
  it("walks only neighbours inside the set, each component sorted, in order of its first file", () => {
    const links: Record<string, string[]> = { c: ["a", "outside"], a: ["c"], b: [], d: ["outside"] };
    expect(connectedComponents(["d", "c", "b", "a"], (file) => links[file] ?? [])).toEqual([
      ["a", "c"],
      ["b"],
      ["d"],
    ]);
  });
});
