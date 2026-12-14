/**
 * Bridge-file ranking for the code graph: betweenness centrality over the
 * import graph.
 *
 * Degree ({@link rankLoadBearing}) says how much depends on a file; it cannot
 * say whether those dependents sit in one corner of the repository or in
 * several. Betweenness can: a file on many shortest paths between other files
 * is what joins otherwise separate parts — a seam such as a git port or a
 * shared result type, which is a cross-cutting design decision and a page
 * candidate that a per-Area partition files under one Area and so tends to
 * under-document. A file can bridge with a modest degree, which is why this is
 * a second ranking rather than a re-weighting of the first.
 *
 * Idea borrowed from graphify (`analyze.py`, MIT — Copyright (c) 2026 Safi
 * Shamsi), which surfaces high-betweenness nodes as cross-community bridges.
 * Computed natively (Brandes, unweighted, undirected) over the `ImportEdge`
 * set we already build — no new extraction and no new dependency.
 *
 * Direction is dropped on purpose: a bridge joins regions whichever way the
 * imports point, and directed shortest paths in an import DAG mostly measure
 * layering depth rather than joining. Barrels and `exclude` matches are noise
 * exactly as for the degree ranking — a barrel sits on every path through its
 * siblings without being an abstraction — so their edges are dropped before
 * any path is counted.
 */

import { LruMap } from "@/lib/util/memo";
import { isBarrel } from "./god-nodes";
import type { ImportEdge } from "./imports";

export type BridgeNode = {
  file: string;
  /**
   * Normalized betweenness in [0, 1]: the share of all file pairs whose
   * shortest paths run through this file (split evenly between equal paths).
   */
  betweenness: number;
  /** Distinct neighbours once noise edges are dropped, for reading against `betweenness`. */
  degree: number;
};

export type BridgeRanking = {
  bridges: BridgeNode[];
  /**
   * True when the graph held more files than `maxSources` and betweenness was
   * estimated from an evenly spaced sample of sources rather than computed
   * from every one. The order is then indicative, not exact.
   */
  approximate: boolean;
};

type BridgeOptions = {
  /** How many top files to return. Default 10. */
  limit?: number;
  /** Extra patterns (beyond barrels) whose files are excluded as mechanical hubs. */
  exclude?: readonly RegExp[];
  /**
   * Brandes is O(sources × edges). Above this many files, sources are sampled
   * at an even stride over the sorted file list (deterministic) and scores
   * scaled up, so a very large repository answers in bounded time instead of
   * pinning the request. Default 2000.
   */
  maxSources?: number;
};

const DEFAULT_LIMIT = 10;
const DEFAULT_MAX_SOURCES = 2000;

export function rankBridges(
  nodes: readonly string[],
  edges: readonly ImportEdge[],
  opts: BridgeOptions = {},
): BridgeRanking {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const maxSources = Math.max(1, opts.maxSources ?? DEFAULT_MAX_SOURCES);
  const exclude = opts.exclude ?? [];
  const isNoise = (f: string): boolean => isBarrel(f) || exclude.some((re) => re.test(f));

  const files = [...new Set(nodes)].filter((f) => !isNoise(f)).sort();
  const index = new Map(files.map((f, i) => [f, i]));
  const neighbourSets: Set<number>[] = files.map(() => new Set());
  for (const e of edges) {
    const a = index.get(e.from);
    const b = index.get(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    neighbourSets[a].add(b);
    neighbourSets[b].add(a);
  }
  const adj = neighbourSets.map((s) => [...s]);
  const n = files.length;

  const approximate = n > maxSources;
  const sources: number[] = [];
  if (approximate) {
    const stride = n / maxSources;
    for (let k = 0; k < maxSources; k++) sources.push(Math.floor(k * stride));
  } else {
    for (let s = 0; s < n; s++) sources.push(s);
  }

  const score = bridgeScores(adj, sources);
  // Each undirected pair is counted from both ends, hence the halving; then
  // normalize by the pair count among the other n−1 files.
  const scale = approximate ? n / sources.length : 1;
  const pairs = ((n - 1) * (n - 2)) / 2;
  const ranked: BridgeNode[] = [];
  for (let i = 0; i < n; i++) {
    const raw = (score[i] * scale) / 2;
    if (raw <= 0) continue;
    ranked.push({
      file: files[i],
      betweenness: pairs > 0 ? raw / pairs : 0,
      degree: adj[i].length,
    });
  }
  ranked.sort((a, b) => b.betweenness - a.betweenness || a.file.localeCompare(b.file));
  return { bridges: ranked.slice(0, limit), approximate };
}

// Coverage and Planning often see the same graph with a different set of
// documented files. Only Brandes' numeric scores depend solely on the
// ordered adjacency lists and sampled sources. Names, filters, limits and
// the caller's mutable result are handled outside the memo.
const scoresByGraph = new LruMap<string, Float64Array>(4);
const MAX_GRAPH_KEY_CHARS = 1024 * 1024;

function bridgeScores(adj: number[][], sources: number[]): Float64Array {
  const key = JSON.stringify([adj, sources]);
  const hit = scoresByGraph.get(key);
  if (hit) return hit;

  const n = adj.length;
  const score = new Float64Array(n);
  // Buffers reused across sources; Brandes' single-source pass.
  const sigma = new Float64Array(n);
  const dist = new Int32Array(n);
  const delta = new Float64Array(n);
  const queue = new Int32Array(n);
  for (const s of sources) {
    sigma.fill(0);
    dist.fill(-1);
    delta.fill(0);
    sigma[s] = 1;
    dist[s] = 0;
    let head = 0;
    let tail = 0;
    queue[tail++] = s;
    while (head < tail) {
      const v = queue[head++];
      for (const w of adj[v]) {
        if (dist[w] < 0) {
          dist[w] = dist[v] + 1;
          queue[tail++] = w;
        }
        if (dist[w] === dist[v] + 1) sigma[w] += sigma[v];
      }
    }
    // Back-propagate dependencies in reverse BFS order. Predecessors are
    // recovered from `dist` instead of stored, which keeps memory O(n).
    for (let i = tail - 1; i > 0; i--) {
      const w = queue[i];
      const coeff = (1 + delta[w]) / sigma[w];
      for (const v of adj[w]) {
        if (dist[v] === dist[w] - 1) delta[v] += sigma[v] * coeff;
      }
      score[w] += delta[w];
    }
  }

  if (key.length <= MAX_GRAPH_KEY_CHARS) scoresByGraph.set(key, score);
  return score;
}
