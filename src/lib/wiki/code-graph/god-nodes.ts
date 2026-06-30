/**
 * Load-bearing file ranking for the bootstrap code-graph (COD-51).
 *
 * `cluster.ts` only *partitions* the import graph; it never *ranks* nodes.
 * Degree-ranking the same graph surfaces the load-bearing files — the
 * most-connected "everything flows through these" abstractions — which is
 * directly useful for deciding which files deserve their own page and for an
 * Overview "core abstractions" section.
 *
 * Idea borrowed from graphify (`analyze.py::god_nodes`, MIT — Copyright (c) 2026
 * Safi Shamsi): rank by degree, with noise filters. Pure computation over the
 * `ImportEdge` set we already build — no new extraction. Reader-graph display is
 * out of scope (ADR-0016 keeps code out of the page-centric graph); this is an
 * authoring/selection signal.
 */

import type { ImportEdge } from "./imports";

/** A ranked file with its connectivity. `degree` is `inDegree + outDegree`. */
export type GodNode = {
  file: string;
  /** Distinct files that import this one (fan-in). */
  inDegree: number;
  /** Distinct files this one imports (fan-out). */
  outDegree: number;
  /** `inDegree + outDegree`, the ranking key. */
  degree: number;
};

export type GodNodeOptions = {
  /** How many top files to return. Default 10. */
  limit?: number;
  /** Extra patterns (beyond barrels) whose files are excluded as mechanical hubs. */
  exclude?: readonly RegExp[];
};

/**
 * Barrel / re-export files: `index.{ts,tsx,js,…}` and Python `__init__.py`.
 * These mechanically accumulate edges (every sibling module flows through them)
 * without being real abstractions, so they are excluded from the ranking *and*
 * never contribute to another file's degree.
 */
export const BARREL_RE = /(^|\/)(index\.[cm]?[jt]sx?|__init__\.py)$/;

export function isBarrel(path: string): boolean {
  return BARREL_RE.test(path);
}

/**
 * Rank files by import-graph degree, load-bearing first. Degree counts *distinct*
 * import relationships (edges), not repeat imports — a file imported by ten
 * modules outranks one imported ten times by a single module. Edges touching a
 * noise file (barrel or `exclude` match) are dropped before counting, so trivial
 * hubs neither rank nor inflate their neighbours. Ties break by fan-in (the
 * load-bearing signal) then file path, so the order is deterministic. Isolated
 * files rank last with degree 0.
 */
export function rankLoadBearing(
  nodes: readonly string[],
  edges: readonly ImportEdge[],
  opts: GodNodeOptions = {},
): GodNode[] {
  const limit = opts.limit ?? 10;
  const exclude = opts.exclude ?? [];
  const isNoise = (f: string): boolean => isBarrel(f) || exclude.some((re) => re.test(f));

  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const e of edges) {
    if (e.from === e.to || isNoise(e.from) || isNoise(e.to)) continue;
    outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + 1);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const ranked: GodNode[] = [];
  for (const file of nodes) {
    if (isNoise(file)) continue;
    const inDegree = inDeg.get(file) ?? 0;
    const outDegree = outDeg.get(file) ?? 0;
    ranked.push({ file, inDegree, outDegree, degree: inDegree + outDegree });
  }

  ranked.sort(
    (a, b) =>
      b.degree - a.degree || b.inDegree - a.inDegree || a.file.localeCompare(b.file),
  );
  return ranked.slice(0, limit);
}
