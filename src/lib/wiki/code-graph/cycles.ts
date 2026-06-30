/**
 * Import-cycle detection for the bootstrap code-graph (COD-50).
 *
 * We already build a file-level import graph (`ImportEdge` from `imports.ts`) but
 * never mine it for **circular dependencies**. Circular import coupling — "these
 * modules are tangled" — is a high-value architectural signal a wiki reader wants
 * flagged. This enumerates the *directed* simple cycles in that graph.
 *
 * Idea borrowed from graphify (`analyze.py::find_import_cycles`, MIT — Copyright
 * (c) 2026 Safi Shamsi). Pure graph computation over data we already have — no new
 * extraction. Surfacing (Overview "Architecture insights" / per-Area warnings) is
 * a follow-up; computation lands here.
 */

import type { ImportEdge } from "./imports";

/**
 * A directed simple cycle, listed in traversal order and rotated to start at its
 * lexicographically smallest file. `["a", "b", "c"]` means `a → b → c → a`.
 */
export type ImportCycle = string[];

export type CycleOptions = {
  /**
   * Longest cycle (in files) to enumerate. graphify caps at 5 to avoid the
   * exponential blow-up of unbounded simple-cycle enumeration. Default 5.
   */
  maxLength?: number;
  /** Cap on how many cycles to return (shortest-first). Default 20. */
  limit?: number;
};

/**
 * Enumerate the directed simple cycles in the file-level import graph, shortest
 * first. Each cycle is returned once — rotations are de-duplicated by only ever
 * recording a cycle from its lexicographically smallest member (the DFS never
 * steps to a file ordered before its start), which also guarantees the returned
 * order starts at that smallest file. Self-loops (`a → a`) are ignored; they
 * aren't meaningful architectural cycles and `buildImportEdges` drops them anyway.
 * Output is deterministic: sorted by length then path. Bounded by `maxLength` and
 * `limit`.
 */
export function findImportCycles(
  edges: readonly ImportEdge[],
  opts: CycleOptions = {},
): ImportCycle[] {
  const maxLength = opts.maxLength ?? 5;
  const limit = opts.limit ?? 20;

  const adj = new Map<string, Set<string>>();
  const nodes = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue; // ignore self-loops
    nodes.add(e.from);
    nodes.add(e.to);
    let outs = adj.get(e.from);
    if (!outs) adj.set(e.from, (outs = new Set()));
    outs.add(e.to);
  }

  const cycles: ImportCycle[] = [];
  const path: string[] = [];
  const onPath = new Set<string>();

  for (const start of [...nodes].sort()) {
    const dfs = (current: string): void => {
      for (const next of adj.get(current) ?? []) {
        if (next === start) {
          if (path.length >= 2) cycles.push([...path]); // closed back to the start
          continue;
        }
        // Keep `start` the minimum so each cycle is found once, from its min.
        if (next < start || onPath.has(next) || path.length >= maxLength) continue;
        path.push(next);
        onPath.add(next);
        dfs(next);
        path.pop();
        onPath.delete(next);
      }
    };
    path.push(start);
    onPath.add(start);
    dfs(start);
    path.pop();
    onPath.delete(start);
  }

  cycles.sort((a, b) => a.length - b.length || a.join("\0").localeCompare(b.join("\0")));
  return cycles.slice(0, limit);
}
