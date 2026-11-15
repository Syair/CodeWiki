/**
 * Import-graph reads for the Live endpoint — pure over a graph
 * snapshot and the Routing map, so what an agent is told about a file is
 * fixture-testable without a repository.
 *
 * Two questions, one graph. `codeGraphSummary` is the repository at a glance:
 * how much of it is a graph node, which files the repo leans on (the same
 * load-bearing ranking the Gap list orders by), and where imports go round in
 * a circle. `fileImports` is one file's neighborhood — who depends on it, what
 * it depends on, the cycles it sits in — with the file and every neighbor
 * joined to the pages citing it, so an edit's blast radius arrives with the
 * prose that constrains it. That join is the point: code stays out of the
 * graph *view* and put "I'm touching this file, what covers it" on the
 * Live endpoint, and the reverse index alone answers it for one file, not for
 * the files around it.
 *
 * Nothing here is a second graph. The snapshot is the one `loadImportGraph`
 * builds for Coverage, Planning and the bootstrap (COD-197), and the file →
 * pages join is the Routing map's `byFile`. File-level only, by design: a
 * symbol-level call graph is a deferred roadmap question, not a read
 * this module can fake.
 */

import { isGraphNodePath, type ImportEdge } from "@/lib/code/graph/imports";
import { rankLoadBearing, type GodNode } from "@/lib/code/graph/god-nodes";
import { rankBridges, type BridgeNode } from "@/lib/code/graph/bridges";
import { findImportCycles, type ImportCycle } from "@/lib/code/graph/cycles";
import { citingPages, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { toPosixPath } from "@/lib/util/path";

/** The File universe plus its import edges, as every consumer receives it. */
type GraphSnapshot = {
  nodes: readonly string[];
  edges: readonly ImportEdge[];
};

type CitingPage = { id: string; slug: string; title: string };

/** One edge endpoint, with the pages that document it. */
type FileNeighbor = {
  path: string;
  /** Import count along this edge — how many statements bind the two files. */
  weight: number;
  /** Up to {@link NEIGHBOR_PAGE_LIMIT} citing pages; `pageCount` is the total. */
  pages: CitingPage[];
  pageCount: number;
};

export type FileImports = {
  /** The normalized, project-relative POSIX path that is the graph node. */
  path: string;
  /** Distinct files importing this one (raw fan-in; barrels included). */
  inDegree: number;
  /** Distinct files this one imports (raw fan-out; barrels included). */
  outDegree: number;
  importers: FileNeighbor[];
  importersTruncated: boolean;
  imports: FileNeighbor[];
  importsTruncated: boolean;
  /** Import cycles this file is a member of, shortest first. */
  cycles: ImportCycle[];
  cyclesTruncated: boolean;
  pages: CitingPage[];
};

export type CodeGraphSummary = {
  fileCount: number;
  edgeCount: number;
  /** Degree-ranked files, barrels excluded — see {@link rankLoadBearing}. */
  loadBearing: GodNode[];
  /**
   * Betweenness-ranked files that `loadBearing` does not already list — see
   * {@link rankBridges}. On a real repository the top of both rankings is
   * mostly the same hubs, so only what degree misses is worth the payload:
   * low-degree seams that still join separate parts of the code.
   */
  bridges: BridgeNode[];
  /** True when betweenness was estimated from sampled sources (very large graphs). */
  bridgesApproximate: boolean;
  cycles: ImportCycle[];
  cyclesTruncated: boolean;
};

/** Neighbors returned per direction when the caller names no limit. */
const DEFAULT_NEIGHBOR_LIMIT = 25;
/** Load-bearing files and cycles returned when the caller names no limit. */
const DEFAULT_SUMMARY_LIMIT = 10;
/**
 * Citing pages carried per neighbor. A hub neighbor (`operations.ts` is cited
 * by thirteen pages on the dogfood wiki) would otherwise dominate the payload
 * of every file that touches it; the subject file keeps its full list, since
 * it is what the caller asked about, and `pageCount` says what was cut.
 */
const NEIGHBOR_PAGE_LIMIT = 5;
/**
 * Cycles enumerated repo-wide before filtering to one file. Cycle enumeration
 * cannot start from an arbitrary member (the walk de-duplicates rotations by
 * starting at each cycle's smallest file), so a file read takes a bounded pool
 * and filters it; `cyclesTruncated` says when the pool itself was capped.
 */
const CYCLE_POOL = 200;

/** Graph nodes are project-relative POSIX; meet a caller's spelling halfway. */
export function normalizeGraphPath(input: string): string {
  let path = toPosixPath(input.trim());
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

/**
 * Why a path is not a node — the caller-facing half of a miss. The policy
 * that excludes a file is deliberate (the exclude set is load-bearing), so the answer says which side of it the path fell on.
 */
export function explainNonNode(path: string): string {
  return isGraphNodePath(path)
    ? `${path} is not a tracked source file of this repository ` +
        "(paths are project-relative; the file must be committed or staged)"
    : `${path} is excluded from the import graph by policy: tests, configs, ` +
        "generated or vendored code, and unsupported languages are not graph nodes";
}

export function codeGraphSummary(
  snapshot: GraphSnapshot,
  opts: { limit?: number } = {},
): CodeGraphSummary {
  const limit = opts.limit ?? DEFAULT_SUMMARY_LIMIT;
  // One past the limit, so truncation is observed rather than guessed.
  const cycles = findImportCycles(snapshot.edges, { limit: limit + 1 });
  const loadBearing = rankLoadBearing(snapshot.nodes, snapshot.edges, { limit });
  const listed = new Set(loadBearing.map((n) => n.file));
  // Rank past the limit by the files already listed, so dropping them still
  // leaves `limit` bridges when the graph has that many.
  const ranking = rankBridges(snapshot.nodes, snapshot.edges, { limit: limit + listed.size });
  return {
    fileCount: snapshot.nodes.length,
    edgeCount: snapshot.edges.length,
    loadBearing,
    bridges: ranking.bridges.filter((b) => !listed.has(b.file)).slice(0, limit),
    bridgesApproximate: ranking.approximate,
    cycles: cycles.slice(0, limit),
    cyclesTruncated: cycles.length > limit,
  };
}

const byWeightThenPath = (
  a: readonly [string, number],
  b: readonly [string, number],
): number => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/**
 * One file's import neighborhood, or null when the path is not a graph node
 * (the caller decides how to say so — see {@link explainNonNode}).
 */
export function fileImports(
  snapshot: GraphSnapshot,
  map: RoutingMap,
  requested: string,
  opts: { limit?: number } = {},
): FileImports | null {
  const path = normalizeGraphPath(requested);
  if (!snapshot.nodes.includes(path)) return null;
  const limit = opts.limit ?? DEFAULT_NEIGHBOR_LIMIT;

  // Edges are one per (from, to) pair; summing is defensive against a snapshot
  // that ever carries duplicates, and costs nothing.
  const importers = new Map<string, number>();
  const imports = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.from === edge.to) continue;
    if (edge.to === path) {
      importers.set(edge.from, (importers.get(edge.from) ?? 0) + edge.weight);
    } else if (edge.from === path) {
      imports.set(edge.to, (imports.get(edge.to) ?? 0) + edge.weight);
    }
  }
  const neighbors = (edges: Map<string, number>): FileNeighbor[] =>
    [...edges]
      .sort(byWeightThenPath)
      .slice(0, limit)
      .map(([neighbor, weight]) => {
        const pages = citingPages(map, neighbor);
        return {
          path: neighbor,
          weight,
          pages: pages.slice(0, NEIGHBOR_PAGE_LIMIT),
          pageCount: pages.length,
        };
      });

  const pool = findImportCycles(snapshot.edges, { limit: CYCLE_POOL });
  const mine = pool.filter((cycle) => cycle.includes(path));

  return {
    path,
    inDegree: importers.size,
    outDegree: imports.size,
    importers: neighbors(importers),
    importersTruncated: importers.size > limit,
    imports: neighbors(imports),
    importsTruncated: imports.size > limit,
    cycles: mine.slice(0, limit),
    cyclesTruncated: mine.length > limit || pool.length >= CYCLE_POOL,
    pages: citingPages(map, path),
  };
}
