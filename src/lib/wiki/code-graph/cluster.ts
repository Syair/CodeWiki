/**
 * Code-graph partition for the bootstrap (ADR-0022, COD-37).
 *
 * Build an undirected weighted graph from import edges and run **Louvain** to
 * partition files into communities — one community becomes one **Area** (a
 * forest root). The partition is *authoritative*; the naming agent (COD-38) only
 * names communities and may propose merges, it never repartitions.
 *
 * Two guardrails run before anyone sees the result (ADR-0022 "Cluster quality is
 * guarded"): tiny communities (`< minClusterSize` files) are merged into their
 * strongest neighbour, and if more than `maxAreas` remain the smallest are
 * merged down. Louvain is seeded so the same code reproduces the same Areas.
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
          rng: mulberry32(opts.seed ?? 0x5eed),
        })
      : Object.fromEntries(nodes.map((n, i) => [n, i]));

  const communities: CommMap = new Map();
  for (const n of nodes) {
    const c = mapping[n] ?? 0;
    const arr = communities.get(c);
    if (arr) arr.push(n);
    else communities.set(c, [n]);
  }

  mergeTiny(graph, communities, minSize);
  capCount(graph, communities, maxAreas);

  return [...communities.values()]
    .map((files) => files.slice().sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
    .map((files, id) => ({ id, files }));
}
