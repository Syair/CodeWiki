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
 * The split guardrail borrows graphify's idea (cluster.py / analyze.py, MIT —
 * Copyright (c) 2026 Safi Shamsi): re-run community detection on any community
 * that is either *oversized* (more than a fraction of the whole graph) or *low
 * cohesion* (large enough yet too sparsely connected to be one coherent Area),
 * and splice the sub-communities back in. We do it natively with our own seeded
 * `louvain()` rather than porting code.
 */

import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type { ImportEdge } from "./imports";

/** A community of files = one Area. `id` is a stable index into the sorted set. */
export type Area = { id: number; files: string[] };

/**
 * The Area size floor (ADR-0022): communities smaller than this are never
 * Areas. Shared with Refresh Areas' assign mode, which holds sub-floor
 * components back as Unmapped instead of merging them into a neighbour.
 */
export const DEFAULT_MIN_CLUSTER_SIZE = 3;

/**
 * Scaled default for `maxAreas`. Observed Louvain granularity on real repos
 * lands near a dozen files per community, so the default cap tracks ~one Area
 * per 12 files instead of fighting the natural count — `capCount` merging past
 * it builds exactly the agglomerate Areas the split guardrail exists to
 * prevent. Clamped to [12, 64]: repos under ~150 files keep the historical
 * cap, and the ceiling stays a fragmentation backstop now that sidebar
 * readability is the Category tier's job (ADR-0032), not the cap's.
 */
export function defaultMaxAreas(fileCount: number): number {
  return Math.min(64, Math.max(12, Math.round(fileCount / 12)));
}

export type PartitionOptions = {
  /** Louvain resolution — higher splits more finely. Default 1. */
  resolution?: number;
  /** Communities smaller than this are merged into a neighbour. Default 3. */
  minClusterSize?: number;
  /** Hard cap on Areas; the smallest are merged down to reach it. Defaults to {@link defaultMaxAreas} of the file count. */
  maxAreas?: number;
  /**
   * A community larger than this fraction of the whole graph is recursively
   * re-partitioned before the merge guardrails run. Default 0.25.
   */
  oversizeFraction?: number;
  /** A community is only ever split on *size* if it has at least this many files. Default 10. */
  minSplitSize?: number;
  /**
   * A community at/above `minCohesionSize` whose internal-edge density (see
   * `cohesion`) is below this is re-partitioned even when it isn't oversized — a
   * medium-but-incoherent Area is a better split candidate than a large cohesive
   * one. Default 0.15.
   */
  minCohesion?: number;
  /** A community is only ever split on *cohesion* if it has at least this many files. Default 5. */
  minCohesionSize?: number;
  /** Seed for the deterministic RNG, so partitions are reproducible. */
  seed?: number;
  /** Optional operation counters for deterministic partition-performance tests. */
  stats?: PartitionStats;
};

/** Counters for the incremental tiny-community index (not wall-clock timing). */
export type PartitionStats = {
  tinyIndexBuilds: number;
  tinyMembershipUpdates: number;
  tinyMerges: number;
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

function mergeInto(
  communities: CommMap,
  from: number,
  to: number,
  nodeComm?: Map<string, number>,
  stats?: PartitionStats,
): void {
  const moved = communities.get(from)!;
  communities.get(to)!.push(...moved);
  if (nodeComm) {
    for (const file of moved) {
      nodeComm.set(file, to);
      if (stats) stats.tinyMembershipUpdates += 1;
    }
  }
  if (stats) stats.tinyMerges += 1;
  communities.delete(from);
}

type TinyHeapEntry = { id: number; size: number };

/** Max-heap ordered by community size, then original map insertion order. */
type TinyCommunityIndex = {
  order: Map<number, number>;
  heap: TinyHeapEntry[];
};

function heapBefore(a: TinyHeapEntry, b: TinyHeapEntry, order: Map<number, number>): boolean {
  return a.size > b.size || (a.size === b.size && order.get(a.id)! < order.get(b.id)!);
}

function heapPush(heap: TinyHeapEntry[], entry: TinyHeapEntry, order: Map<number, number>): void {
  heap.push(entry);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = Math.floor((i - 1) / 2);
    if (!heapBefore(heap[i], heap[parent], order)) break;
    [heap[i], heap[parent]] = [heap[parent], heap[i]];
    i = parent;
  }
}

function heapPop(heap: TinyHeapEntry[], order: Map<number, number>): TinyHeapEntry | undefined {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0 && last) {
    heap[0] = last;
    let i = 0;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let best = i;
      if (left < heap.length && heapBefore(heap[left], heap[best], order)) best = left;
      if (right < heap.length && heapBefore(heap[right], heap[best], order)) best = right;
      if (best === i) break;
      [heap[i], heap[best]] = [heap[best], heap[i]];
      i = best;
    }
  }
  return top;
}

function createTinyCommunityIndex(communities: CommMap): TinyCommunityIndex {
  const index: TinyCommunityIndex = { order: new Map(), heap: [] };
  let order = 0;
  for (const [id, files] of communities) {
    index.order.set(id, order++);
    heapPush(index.heap, { id, size: files.length }, index.order);
  }
  return index;
}

function refreshTinyCommunityIndex(
  index: TinyCommunityIndex,
  communities: CommMap,
  id: number,
): void {
  const files = communities.get(id);
  if (files) heapPush(index.heap, { id, size: files.length }, index.order);
}

/** Largest live community other than `exclude`, with lazy heap deletion. */
function largestOtherIndexed(
  index: TinyCommunityIndex,
  communities: CommMap,
  exclude: number,
): number | null {
  const held: TinyHeapEntry[] = [];
  let best: number | null = null;
  while (index.heap.length > 0) {
    const entry = heapPop(index.heap, index.order);
    if (!entry) break;
    const files = communities.get(entry.id);
    if (!files || files.length !== entry.size) continue;
    held.push(entry);
    if (entry.id !== exclude) {
      best = entry.id;
      break;
    }
  }
  for (const entry of held) heapPush(index.heap, entry, index.order);
  return best;
}

/** Fold communities smaller than `minSize` into their strongest neighbour. */
function mergeTiny(
  graph: Graph,
  communities: CommMap,
  minSize: number,
  stats?: PartitionStats,
): void {
  let changed = true;
  // The inverse is stable as communities merge: only files in the removed
  // (tiny) source need reassignment. Rebuilding it after every merge made a
  // repository of singleton files quadratic in its file count.
  const nodeComm = invert(communities);
  const largestIndex = createTinyCommunityIndex(communities);
  if (stats) stats.tinyIndexBuilds += 1;
  while (changed) {
    changed = false;
    if (communities.size <= 1) return;
    for (const [c, files] of communities) {
      if (files.length >= minSize) continue;
      const target =
        strongestNeighbour(connectingWeights(graph, files, nodeComm, c)) ??
        largestOtherIndexed(largestIndex, communities, c);
      if (target === null) continue;
      mergeInto(communities, c, target, nodeComm, stats);
      refreshTinyCommunityIndex(largestIndex, communities, target);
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
 * Induce the weighted subgraph on `members` (only edges with both ends inside).
 *
 * Iterates member-*incident* edges (the node-scoped `forEachEdge` overload
 * `connectingWeights` already uses), never the whole repo edge set: the split
 * guardrail recurses, so a whole-graph scan per candidate community makes the
 * partition superlinear in file count. Node-scoped iteration reaches an internal
 * edge from both ends, so an edge is taken only from the end it is *stored*
 * under — each one lands exactly once, as the whole-graph scan did.
 */
function induceSubgraph(graph: Graph, members: readonly string[]): Graph {
  const memberSet = new Set(members);
  const sub = new Graph({ type: "undirected" });
  for (const m of members) sub.addNode(m);
  for (const m of members) {
    graph.forEachEdge(m, (_e, attr, source, target) => {
      if (source !== m || !memberSet.has(target)) return;
      sub.addEdge(source, target, { weight: attr.weight });
    });
  }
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
 * Internal-edge **density** of `files` within `graph`: the number of distinct
 * edges with both endpoints in the set, divided by the number possible between
 * them (`n*(n-1)/2`). A value in `[0, 1]` — `1` is fully connected, near `0` is
 * a sparse, tree-like sprawl. Edge *weights* are intentionally ignored: this
 * measures structural connectedness (how tangled the files are), not import
 * traffic. A set of fewer than two files is trivially cohesive (`1`).
 *
 * This is the cohesion signal graphify checks before subdividing a community
 * (analyze.py `cohesion_score`; MIT — Copyright (c) 2026 Safi Shamsi).
 *
 * Like {@link induceSubgraph}, this walks member-incident edges only — it is
 * called once per candidate community on every recursion level, so scanning the
 * whole repo edge set here dominated the partition's runtime.
 */
export function cohesion(graph: Graph, files: readonly string[]): number {
  const n = files.length;
  if (n < 2) return 1;
  const inside = new Set(files);
  let internal = 0;
  for (const f of files) {
    if (!graph.hasNode(f)) continue; // a file outside the graph has no edges
    graph.forEachEdge(f, (_e, _attr, source, target) => {
      // Both ends see the edge; count it only from the end it is stored under.
      if (source !== f) return;
      if (inside.has(target)) internal++;
    });
  }
  return internal / ((n * (n - 1)) / 2);
}

/**
 * Recursively split communities that are too big or too incoherent to be one
 * Area (graphify idea, MIT — Copyright (c) 2026 Safi Shamsi). A community is
 * split when it is either
 *   - **oversized**: more than `oversizeFraction * totalFiles` files and at
 *     least `minSplitSize` files; or
 *   - **low cohesion**: at least `minCohesionSize` files and `cohesion` below
 *     `minCohesion`.
 * We induce its subgraph and re-run `louvain()` with a re-derived seed, recursing
 * into the pieces. If the re-partition doesn't actually break it up (one
 * community out, or no internal edges) the original is kept. The oversize
 * fraction is always measured against the *whole* graph, so the threshold is
 * stable across recursion depth.
 */
function splitCommunities(
  graph: Graph,
  communities: CommMap,
  opts: {
    totalFiles: number;
    oversizeFraction: number;
    minSplitSize: number;
    minCohesion: number;
    minCohesionSize: number;
    resolution: number;
    seed: number;
  },
): CommMap {
  const threshold = opts.oversizeFraction * opts.totalFiles;
  const out: CommMap = new Map();
  let nextId = 0;

  const recurse = (members: string[]): void => {
    const n = members.length;
    const oversized = n > threshold && n >= opts.minSplitSize;
    const incoherent =
      n >= opts.minCohesionSize && cohesion(graph, members) < opts.minCohesion;
    const sub = oversized || incoherent ? induceSubgraph(graph, members) : null;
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
  const minSize = opts.minClusterSize ?? DEFAULT_MIN_CLUSTER_SIZE;
  const maxAreas = opts.maxAreas ?? defaultMaxAreas(nodes.length);
  const resolution = opts.resolution ?? 1;
  const oversizeFraction = opts.oversizeFraction ?? 0.25;
  const minSplitSize = opts.minSplitSize ?? 10;
  const minCohesion = opts.minCohesion ?? 0.15;
  const minCohesionSize = opts.minCohesionSize ?? 5;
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

  const split = splitCommunities(graph, communities, {
    totalFiles: nodes.length,
    oversizeFraction,
    minSplitSize,
    minCohesion,
    minCohesionSize,
    resolution,
    seed,
  });
  mergeTiny(graph, split, minSize, opts.stats);
  capCount(graph, split, maxAreas);

  return [...split.values()]
    .map((files) => files.slice().sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
    .map((files, id) => ({ id, files }));
}

/**
 * The connected components of `files` under an undirected neighbour relation,
 * counting only neighbours inside the set. Deterministic: each component is
 * sorted, and components come in the order of their smallest file.
 * `neighbours` is the caller's adjacency, so a caller holding an incidence
 * index walks only the edges each file touches.
 */
export function connectedComponents(
  files: readonly string[],
  neighbours: (file: string) => Iterable<string>,
): string[][] {
  const members = new Set(files);
  const seen = new Set<string>();
  const components: string[][] = [];
  for (const start of [...files].sort()) {
    if (seen.has(start)) continue;
    const stack = [start];
    const component: string[] = [];
    seen.add(start);
    while (stack.length > 0) {
      const current = stack.pop()!;
      component.push(current);
      for (const next of neighbours(current)) {
        if (!members.has(next) || seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    components.push(component.sort());
  }
  return components;
}
