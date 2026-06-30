/**
 * Code-graph partition for the bootstrap (ADR-0022, COD-37).
 *
 * Build an undirected weighted graph from import edges and run **Louvain** to
 * partition files into communities — one community becomes one **Area** (a
 * forest root). The partition is *authoritative*; the naming agent (COD-38) only
 * names communities and may propose merges, it never repartitions.
 *
 * Three guardrails run before anyone sees the result (ADR-0022 "Cluster quality
 * is guarded"): a community that dominates the graph is recursively re-partitioned
 * (split); tiny communities (`< minClusterSize` files) are merged into their
 * strongest neighbour; and if more than `maxAreas` remain the smallest are merged
 * down. Order is split → merge-tiny → cap, so the merge guardrails still bound the
 * final Area count. Louvain is seeded so the same code reproduces the same Areas.
 *
 * The split guardrail borrows graphify's idea (cluster.py, MIT — Copyright (c)
 * 2026 Safi Shamsi): re-run community detection on any community exceeding a
 * fraction of the whole graph and splice the sub-communities back in. We do it
 * natively with our own seeded `louvain()` rather than porting code.
 */

import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type { ImportEdge } from "./imports";

/** A community of files = one Area. `id` is a stable index into the sorted set. */
export type Area = { id: number; files: string[] };

export type PartitionOptions = {
  /** Louvain resolution — higher splits more finely. Default 1. */
  resolution?: number;
  /** Communities smaller than this are merged into a neighbour. Default 3. */
  minClusterSize?: number;
  /** Hard cap on Areas; the smallest are merged down to reach it. Default 12. */
  maxAreas?: number;
  /**
   * A community larger than this fraction of the whole graph is recursively
   * re-partitioned before the merge guardrails run. Default 0.25.
   */
  oversizeFraction?: number;
  /** A community is only ever split if it has at least this many files. Default 10. */
  minSplitSize?: number;
  /** Seed for the deterministic RNG, so partitions are reproducible. */
  seed?: number;
};

/** Small seeded PRNG (mulberry32) — deterministic Louvain across runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type CommMap = Map<number, string[]>;

function invert(communities: CommMap): Map<string, number> {
  const m = new Map<string, number>();
  for (const [c, files] of communities) for (const f of files) m.set(f, c);
  return m;
}

/** Summed edge weight from `members` to each *other* community. */
function connectingWeights(
  graph: Graph,
  members: readonly string[],
  nodeComm: Map<string, number>,
  selfComm: number,
): Map<number, number> {
  const acc = new Map<number, number>();
  for (const m of members) {
    graph.forEachEdge(m, (_e, attr, source, target) => {
      const other = source === m ? target : source;
      const oc = nodeComm.get(other);
      if (oc === undefined || oc === selfComm) return;
      acc.set(oc, (acc.get(oc) ?? 0) + ((attr.weight as number) ?? 1));
    });
  }
  return acc;
}

function strongestNeighbour(weights: Map<number, number>): number | null {
  let best: number | null = null;
  let bestW = -Infinity;
  for (const [c, w] of weights) {
    if (w > bestW) {
      bestW = w;
      best = c;
    }
  }
  return best;
}

/** Largest community other than `exclude`, as a fallback merge target. */
function largestOther(communities: CommMap, exclude: number): number | null {
  let best: number | null = null;
  let bestN = -1;
  for (const [c, files] of communities) {
    if (c === exclude) continue;
    if (files.length > bestN) {
      bestN = files.length;
      best = c;
    }
  }
  return best;
}

function mergeInto(communities: CommMap, from: number, to: number): void {
  communities.get(to)!.push(...communities.get(from)!);
  communities.delete(from);
}

/** Fold communities smaller than `minSize` into their strongest neighbour. */
function mergeTiny(graph: Graph, communities: CommMap, minSize: number): void {
  let changed = true;
  while (changed) {
    changed = false;
    if (communities.size <= 1) return;
    const nodeComm = invert(communities);
    for (const [c, files] of communities) {
      if (files.length >= minSize) continue;
      const target =
        strongestNeighbour(connectingWeights(graph, files, nodeComm, c)) ??
        largestOther(communities, c);
      if (target === null) continue;
      mergeInto(communities, c, target);
      changed = true;
      break; // map mutated — restart the scan
    }
  }
}

/** While there are more than `maxAreas`, merge the smallest into a neighbour. */
function capCount(graph: Graph, communities: CommMap, maxAreas: number): void {
  while (communities.size > maxAreas) {
    let smallest: number | null = null;
    let smallestN = Infinity;
    for (const [c, files] of communities) {
      if (files.length < smallestN) {
        smallestN = files.length;
        smallest = c;
      }
    }
    if (smallest === null) break;
    const nodeComm = invert(communities);
    const target =
      strongestNeighbour(
        connectingWeights(graph, communities.get(smallest)!, nodeComm, smallest),
      ) ?? largestOther(communities, smallest);
    if (target === null) break;
    mergeInto(communities, smallest, target);
  }
}

/** Induce the weighted subgraph on `members` (only edges with both ends inside). */
function induceSubgraph(graph: Graph, members: readonly string[]): Graph {
  const memberSet = new Set(members);
  const sub = new Graph({ type: "undirected" });
  for (const m of members) sub.addNode(m);
  graph.forEachEdge((_e, attr, source, target) => {
    if (memberSet.has(source) && memberSet.has(target)) {
      sub.addEdge(source, target, { weight: attr.weight });
    }
  });
  return sub;
}

/**
 * Re-derive a deterministic seed from the base seed and a community's members
 * (FNV-style fold over the sorted file list), so each induced re-partition is
 * reproducible yet distinct from the top-level pass.
 */
function deriveSplitSeed(base: number, members: readonly string[]): number {
  let h = (base ^ 0x9e3779b9) >>> 0;
  for (const f of [...members].sort()) {
    for (let i = 0; i < f.length; i++) h = Math.imul(h ^ f.charCodeAt(i), 0x01000193) >>> 0;
    h = (h ^ 0x85ebca6b) >>> 0;
  }
  return h >>> 0;
}

/**
 * Recursively split communities that dominate the graph (graphify idea, MIT —
 * Copyright (c) 2026 Safi Shamsi). A community is split when it is both larger
 * than `oversizeFraction * totalFiles` and has at least `minSplitSize` files: we
 * induce its subgraph and re-run `louvain()` with a re-derived seed, recursing
 * into the pieces. If the re-partition doesn't actually break it up (one
 * community out, or no internal edges) the original is kept. The fraction is
 * always measured against the *whole* graph, so the threshold is stable across
 * recursion depth.
 */
function splitOversized(
  graph: Graph,
  communities: CommMap,
  opts: {
    totalFiles: number;
    oversizeFraction: number;
    minSplitSize: number;
    resolution: number;
    seed: number;
  },
): CommMap {
  const threshold = opts.oversizeFraction * opts.totalFiles;
  const out: CommMap = new Map();
  let nextId = 0;

  const recurse = (members: string[]): void => {
    const oversized = members.length > threshold && members.length >= opts.minSplitSize;
    const sub = oversized ? induceSubgraph(graph, members) : null;
    if (!sub || sub.size === 0) {
      out.set(nextId++, members);
      return;
    }
    const mapping = louvain(sub, {
      resolution: opts.resolution,
      getEdgeWeight: "weight",
      rng: mulberry32(deriveSplitSeed(opts.seed, members)),
    });
    const groups = new Map<number, string[]>();
    for (const m of members) {
      const c = mapping[m] ?? 0;
      const arr = groups.get(c);
      if (arr) arr.push(m);
      else groups.set(c, [m]);
    }
    if (groups.size <= 1) {
      out.set(nextId++, members); // re-partition didn't break it up — keep original
      return;
    }
    for (const g of groups.values()) recurse(g);
  };

  for (const files of communities.values()) recurse(files);
  return out;
}

/**
 * Partition repo files into Areas. `nodes` is the full file set (isolated files
 * included — they get folded into a neighbour or the largest Area). Returns
 * Areas sorted largest-first with stable ids.
 */
export function partitionFiles(
  nodes: readonly string[],
  edges: readonly ImportEdge[],
  opts: PartitionOptions = {},
): Area[] {
  const minSize = opts.minClusterSize ?? 3;
  const maxAreas = opts.maxAreas ?? 12;
  const resolution = opts.resolution ?? 1;
  const oversizeFraction = opts.oversizeFraction ?? 0.25;
  const minSplitSize = opts.minSplitSize ?? 10;
  const seed = opts.seed ?? 0x5eed;
  if (nodes.length === 0) return [];

  const graph = new Graph({ type: "undirected" });
  for (const n of nodes) if (!graph.hasNode(n)) graph.addNode(n);
  for (const e of edges) {
    if (!graph.hasNode(e.from) || !graph.hasNode(e.to) || e.from === e.to) continue;
    if (graph.hasEdge(e.from, e.to)) {
      graph.updateEdgeAttribute(e.from, e.to, "weight", (w) => ((w as number) ?? 0) + e.weight);
    } else {
      graph.addEdge(e.from, e.to, { weight: e.weight });
    }
  }

  const mapping: Record<string, number> =
    graph.size > 0
      ? louvain(graph, {
          resolution,
          getEdgeWeight: "weight",
          rng: mulberry32(seed),
        })
      : Object.fromEntries(nodes.map((n, i) => [n, i]));

  const communities: CommMap = new Map();
  for (const n of nodes) {
    const c = mapping[n] ?? 0;
    const arr = communities.get(c);
    if (arr) arr.push(n);
    else communities.set(c, [n]);
  }

  const split = splitOversized(graph, communities, {
    totalFiles: nodes.length,
    oversizeFraction,
    minSplitSize,
    resolution,
    seed,
  });
  mergeTiny(graph, split, minSize);
  capCount(graph, split, maxAreas);

  return [...split.values()]
    .map((files) => files.slice().sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
    .map((files, id) => ({ id, files }));
}
