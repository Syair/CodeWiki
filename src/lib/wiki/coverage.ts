/**
 * Coverage (ADR-0029, COD-68): the live tri-state accounting of what the wiki
 * does and doesn't cover. Every file in the **File universe** — the same
 * tracked-file walk and fixed exclude set the bootstrap code-graph uses
 * (ADR-0022) — is classified at read time by joining current source against
 * the routing map:
 *
 *   - **documented** — at least one *authored* reference: a non-overview page
 *     chose to cite it.
 *   - **mapped** — cited only by mechanically-stamped references (an Area
 *     overview's community file set). The deliberate Round-1 state: a claim of
 *     jurisdiction, not documentation.
 *   - **unmapped** — no page cites it at all; the file appeared after
 *     bootstrap, so a growing count means the partition has drifted.
 *
 * The tier line is stamped-vs-authored (page type is the proxy: only overview
 * pages carry stamped community references), never narrative merit. Coverage is
 * a *computation*, never a stored fact — the denominator moves with every code
 * commit, so nothing here is written to disk or into the routing map.
 *
 * The metric is flat counts; only the **Gap list** worklist is weighted, by
 * import-graph degree (`rankLoadBearing`, COD-51), so "document next" starts
 * where the repo leans hardest. `computeCoverage` is the pure, IO-injected
 * unit-test seam (same pattern as `computeAreas`); `buildCoverageReport` is its
 * on-disk adapter, shared by the reader route and the Live endpoint.
 *
 * The *graph* half of that adapter is cached in process and on disk (see
 * {@link loadImportGraph}) because it is the expensive half — one tree-sitter
 * parse per tracked file — and it depends on the target repo's source and
 * nothing else. The routing map is deliberately **not** cached: it moves every
 * time an agent writes a page, and it is one JSON read.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { listTrackedFiles } from "@/lib/wiki/code-graph/build";
import { buildImportEdges, type ImportEdge } from "@/lib/wiki/code-graph/imports";
import { rankLoadBearing } from "@/lib/wiki/code-graph/god-nodes";
import { loadOrBuildRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";
import { importGraphContentIdentity } from "@/lib/wiki/repository-content";
import {
  readImportGraphArtifact,
  writeImportGraphArtifact,
  type CachedImportGraph,
} from "@/lib/wiki/import-graph-cache";
import { roleOf } from "@/lib/wiki/schema";
import type { WikiTarget } from "@/lib/wiki/target";

export type CoverageTier = "unmapped" | "mapped" | "documented";

/** A page as coverage points at it — enough to render a link. */
export type CoveragePageStub = {
  id: string;
  slug: string;
  title: string;
  url: string;
};

/** One universe file's classification. */
export type FileCoverage = {
  path: string;
  tier: CoverageTier;
  /** Non-overview pages citing this file — the authored references. */
  documentedBy: CoveragePageStub[];
  /** The overview page whose stamped set claims this file, if any. */
  area: CoveragePageStub | null;
};

/** One Gap-list row: a non-documented file, ranked by import-graph degree. */
export type CoverageGap = {
  path: string;
  tier: Exclude<CoverageTier, "documented">;
  /** Distinct-edge degree (barrels and isolated files rank 0). */
  degree: number;
  area: CoveragePageStub | null;
};

/** Per-Area rollup: how much of one overview's claimed territory is written. */
export type AreaCoverage = {
  overview: CoveragePageStub;
  documented: number;
  mapped: number;
  /** Universe files this overview claims (`documented + mapped`). */
  total: number;
};

export type CoverageReport = {
  totals: {
    files: number;
    documented: number;
    mapped: number;
    unmapped: number;
  };
  /** Rollups for every overview that claims at least one universe file. */
  areas: AreaCoverage[];
  /** Every universe file's classification, path-sorted. */
  files: FileCoverage[];
  /** The Gap list: non-documented files, degree-ranked, load-bearing first. */
  gaps: CoverageGap[];
};

function stub(entry: {
  id: string;
  slug: string;
  title: string;
  url: string;
}): CoveragePageStub {
  return { id: entry.id, slug: entry.slug, title: entry.title, url: entry.url };
}

/**
 * Pure core: classify a file universe against a routing map. `universe` is the
 * code-graph's node set (tracked, language-bearing, exclude-filtered files);
 * references to paths outside it (excluded or since-deleted files) simply don't
 * participate — drift, not coverage, owns dangling citations.
 *
 * A file claimed by two overviews is attributed to the first in the map's
 * slug-sorted page order, everywhere — the rollups and the per-file `area`
 * cannot disagree.
 */
export function computeCoverage(input: {
  universe: readonly string[];
  edges: readonly ImportEdge[];
  map: RoutingMap;
}): CoverageReport {
  const { universe, edges, map } = input;
  const inUniverse = new Set(universe);

  // Authored citers (non-overview pages) per file, in map (slug) order.
  const documentedBy = new Map<string, CoveragePageStub[]>();
  // First overview to claim a file wins; map order makes it deterministic.
  const areaByFile = new Map<string, CoveragePageStub>();
  const overviews: { page: CoveragePageStub; files: string[] }[] = [];

  for (const entry of map.pages) {
    if (roleOf(entry) === "area") {
      const claimed: string[] = [];
      for (const path of entry.references) {
        if (!inUniverse.has(path)) continue;
        claimed.push(path);
        if (!areaByFile.has(path)) areaByFile.set(path, stub(entry));
      }
      overviews.push({ page: stub(entry), files: claimed });
    } else {
      for (const path of entry.references) {
        if (!inUniverse.has(path)) continue;
        const citers = documentedBy.get(path) ?? [];
        citers.push(stub(entry));
        documentedBy.set(path, citers);
      }
    }
  }

  const files: FileCoverage[] = [...universe].sort().map((path) => {
    const citers = documentedBy.get(path) ?? [];
    const area = areaByFile.get(path) ?? null;
    const tier: CoverageTier =
      citers.length > 0 ? "documented" : area ? "mapped" : "unmapped";
    return { path, tier, documentedBy: citers, area };
  });

  const totals = { files: universe.length, documented: 0, mapped: 0, unmapped: 0 };
  for (const f of files) totals[f.tier] += 1;

  // Rollups count a file only under the overview that won its claim, so the
  // per-Area sums always reconcile with the headline totals.
  const areas: AreaCoverage[] = [];
  for (const { page, files: claimed } of overviews) {
    let documented = 0;
    let mapped = 0;
    for (const path of claimed) {
      if (areaByFile.get(path)?.id !== page.id) continue;
      if ((documentedBy.get(path)?.length ?? 0) > 0) documented += 1;
      else mapped += 1;
    }
    const total = documented + mapped;
    if (total > 0) areas.push({ overview: page, documented, mapped, total });
  }
  areas.sort((a, b) => a.overview.title.localeCompare(b.overview.title));

  // Degree-rank the whole universe once; files the ranking filters as noise
  // (barrels) or that have no edges fall back to degree 0 and sort last.
  const degreeByFile = new Map(
    rankLoadBearing(universe, edges, { limit: universe.length }).map((g) => [
      g.file,
      g.degree,
    ]),
  );
  const gaps: CoverageGap[] = files
    .filter((f): f is FileCoverage & { tier: "unmapped" | "mapped" } =>
      f.tier !== "documented",
    )
    .map((f) => ({
      path: f.path,
      tier: f.tier,
      degree: degreeByFile.get(f.path) ?? 0,
      area: f.area,
    }))
    .sort((a, b) => b.degree - a.degree || a.path.localeCompare(b.path));

  return { totals, areas, files, gaps };
}

/** The File universe plus its import edges — the repo-only half of a build. */
type ImportGraph = CachedImportGraph;

/**
 * Two-level, content-keyed cache for the File universe walk (COD-perf), in the
 * same discipline as `compile-cache.ts`: a small process LRU in front of one
 * machine-local persisted graph per wiki target.
 *
 * The walk reads and tree-sitter-parses every tracked source file in the target
 * repo, and every Coverage surface re-runs it: the reader route, the Live
 * endpoint's op, the planning-slice builders — and `/api/coverage-map`, which
 * fires on *every drill-down click*, so one Coverage Map session used to pay for
 * a full repo scan per node opened.
 *
 * The key is the graph's own build inputs, never a clock and never whole-repo
 * identity ({@link importGraphContentIdentity}): the node-eligible file list,
 * each node file's content identity, and the exclude/alias policy version.
 * Wiki-only and docs-only commits — every cycle of the dogfooding loop —
 * rotate HEAD without touching a node, so they leave the key alone; an edit
 * to any node file moves it, so a stale universe can't be served. When the
 * key moves, the superseded artifact still pays: its per-file extraction memo
 * confines tree-sitter to the files whose identity moved, while resolution
 * re-runs globally (an add/delete changes what a specifier hits). When git
 * can't answer (not a repo, git unavailable) there is no honest key, so
 * nothing is cached and every call rebuilds.
 *
 * Small and insertion-order evicted: one live target plus whatever a project
 * switch left behind, never a set that grows with uptime.
 */
const GRAPH_CACHE_MAX = 4;
const graphCache = new Map<string, Promise<ImportGraph>>();

async function loadImportGraph(
  cwd: string,
  wikiDir: string,
  git: GitPort,
): Promise<ImportGraph> {
  const read = (p: string) => readFile(join(cwd, p), "utf8");

  const identity = await importGraphContentIdentity(cwd, git);
  if (identity === null) {
    const tracked = await listTrackedFiles(cwd, git);
    const { nodes, edges } = await buildImportEdges(tracked, read);
    return { nodes, edges };
  }
  const { key } = identity;

  const hit = graphCache.get(key);
  if (hit) {
    // Refresh recency: re-insert so the live target survives eviction.
    graphCache.delete(key);
    graphCache.set(key, hit);
    return hit;
  }

  const pending = (async (): Promise<ImportGraph> => {
    const persisted = await readImportGraphArtifact(wikiDir);
    if (persisted && persisted.repositoryKey === key) {
      return { nodes: persisted.nodes, edges: persisted.edges };
    }
    // `identity.tracked` is the same snapshot the key hashed — a second
    // `ls-files` here could straddle a concurrent commit.
    const { nodes, edges, extraction } = await buildImportEdges(
      identity.tracked,
      read,
      { identities: identity.identities, memo: persisted?.extraction },
    );
    // Double-snapshot validation before persisting the memo: each entry pairs
    // the PRE-build identity with bytes read DURING the build, so a file
    // edited in that window would persist old-identity → new-specifiers — and
    // unlike a poisoned whole-graph (overwritten on the next rebuild), a memo
    // entry is carried forward as long as its identity matches, so a later
    // revert to the pre-edit bytes would serve the wrong specifiers forever.
    // Re-snapshot and drop every entry whose identity moved mid-build; the
    // in-memory graph for *this* request is served as-is, matching uncached
    // behavior. Residual window — a file changed AND reverted between the two
    // snapshots of one build — is accepted as microscopic. Costs one extra
    // git call, on the rebuild path only.
    const post = await importGraphContentIdentity(cwd, git);
    if (post === null) return { nodes, edges };
    for (const [path, entry] of extraction) {
      if (post.identities.get(path) !== entry.identity) extraction.delete(path);
    }
    try {
      await writeImportGraphArtifact(wikiDir, {
        repositoryKey: key,
        nodes,
        edges,
        extraction,
      });
    } catch (error) {
      console.error("[coverage] failed to persist import graph cache:", error);
    }
    return { nodes, edges };
  })();
  graphCache.set(key, pending);
  pending.catch(() => {
    // Never cache a failed walk — a transient read error must be retried.
    if (graphCache.get(key) === pending) graphCache.delete(key);
  });

  if (graphCache.size > GRAPH_CACHE_MAX) {
    const oldest = graphCache.keys().next().value;
    if (oldest !== undefined) graphCache.delete(oldest);
  }
  return pending;
}

/** Test/diagnostic hook. */
export function _clearCoverageGraphCache(): void {
  graphCache.clear();
}

/**
 * On-disk adapter: enumerate the File universe at the target's source root,
 * build the import graph for gap ranking, and classify against the wiki's
 * routing map. Both consumers — the `/wiki/coverage` reader route and the Live
 * endpoint's coverage op — call this and nothing else, so the two surfaces
 * cannot disagree.
 */
export async function buildCoverageReport(
  target: WikiTarget,
  git: GitPort = systemGit,
): Promise<CoverageReport> {
  const { nodes, edges } = await loadImportGraph(target.cwd, target.wikiDir, git);
  const map = await loadOrBuildRoutingMap(target.wikiDir);
  return computeCoverage({ universe: nodes, edges, map });
}

/** The coverage report plus the graph inputs the planning-slice builder needs. */
export type CoverageGraph = {
  report: CoverageReport;
  edges: ImportEdge[];
  map: RoutingMap;
};

/**
 * Like {@link buildCoverageReport}, but also returns the import edges and routing
 * map it computed — the extra inputs `buildPlanningSlices` needs (COD-94). One
 * walk, one graph build, one map load feeds both the report and the slices, so a
 * planning batch and its Coverage accounting can never disagree about the graph.
 */
export async function buildCoverageGraph(
  target: WikiTarget,
  git: GitPort = systemGit,
): Promise<CoverageGraph> {
  const { nodes, edges } = await loadImportGraph(target.cwd, target.wikiDir, git);
  const map = await loadOrBuildRoutingMap(target.wikiDir);
  return {
    report: computeCoverage({ universe: nodes, edges, map }),
    // The memo's arrays are shared; hand each caller its own to keep a caller
    // that sorts or appends from reaching into the next request's graph.
    edges: edges.slice(),
    map,
  };
}
