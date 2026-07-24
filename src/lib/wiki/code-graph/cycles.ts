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
 *
 * The search is **iteratively deepened** (all cycles of length 2, then ≤ 3, …)
 * rather than run once at `maxLength`, so `limit` bounds the *work* and not only
 * the output: a repo whose hub files sit in short cycles stops after the cheap
 * shallow pass instead of paying for the full `O(N·d^maxLength)` space first. The
 * result is identical either way — sorting shortest-first means a deeper pass can
 * never displace a cycle a shallower one already found.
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
  /**
   * Hard ceiling on DFS edge expansions across the whole search — the guard for
   * the one shape iterative deepening can't help: a large, hub-heavy graph with
   * *no* short cycles, where every depth must be searched in full to prove it.
   * When the budget runs out mid-pass the partial pass is discarded, so the
   * result is still "every cycle up to some length ≤ `maxLength`, shortest
   * first" — a shorter answer, never a wrong one. Default 25 million (≈1s).
   */
  maxExpansions?: number;
};

/**
 * Enumerate the directed simple cycles in the file-level import graph, shortest
 * first. Each cycle is returned once — rotations are de-duplicated by only ever
 * recording a cycle from its lexicographically smallest member (the DFS never
 * steps to a file ordered before its start), which also guarantees the returned
 * order starts at that smallest file. Self-loops (`a → a`) are ignored; they
 * aren't meaningful architectural cycles and `buildImportEdges` drops them anyway.
 * Output is deterministic: sorted by length then path. Bounded by `maxLength`,
 * `limit` and `maxExpansions`.
 */
export function findImportCycles(
  edges: readonly ImportEdge[],
  opts: CycleOptions = {},
): ImportCycle[] {
  const maxLength = opts.maxLength ?? 5;
  const limit = opts.limit ?? 20;
  let budget = opts.maxExpansions ?? 25_000_000;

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
  const starts = [...nodes].sort();

  /** Every cycle of length ≤ `depth`, or null when the budget ran out mid-pass. */
  const enumerateUpTo = (depth: number): ImportCycle[] | null => {
    const cycles: ImportCycle[] = [];
    const path: string[] = [];
    const onPath = new Set<string>();
    let exhausted = false;

    const dfs = (current: string, start: string): void => {
      for (const next of adj.get(current) ?? []) {
        if (budget-- <= 0) {
          exhausted = true;
          return;
        }
        if (next === start) {
          if (path.length >= 2) cycles.push([...path]); // closed back to the start
          continue;
        }
        // Keep `start` the minimum so each cycle is found once, from its min.
        if (next < start || onPath.has(next) || path.length >= depth) continue;
        path.push(next);
        onPath.add(next);
        dfs(next, start);
        path.pop();
        onPath.delete(next);
        if (exhausted) return;
      }
    };

    for (const start of starts) {
      path.push(start);
      onPath.add(start);
      dfs(start, start);
      path.pop();
      onPath.delete(start);
      if (exhausted) return null;
    }
    return cycles;
  };

  let found: ImportCycle[] = [];
  for (let depth = 2; depth <= maxLength; depth++) {
    const pass = enumerateUpTo(depth);
    if (pass === null) break; // out of budget — keep the last complete depth
    found = pass;
    if (found.length >= limit) break; // deeper cycles can never outrank these
  }

  found.sort((a, b) => a.length - b.length || a.join("\0").localeCompare(b.join("\0")));
  return found.slice(0, limit);
}
