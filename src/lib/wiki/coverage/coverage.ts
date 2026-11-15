/**
 * Coverage (COD-68): the live tri-state accounting of what the wiki
 * does and doesn't cover. Every file in the **File universe** — the same
 * tracked-file walk and fixed exclude set the bootstrap code-graph uses —
 * is classified at read time by joining current source against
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
 * where the repo leans hardest. Each row also carries its betweenness
 * (`rankBridges`), and the top slice of the graph by betweenness is flagged
 * `bridge`: a seam that joins otherwise separate parts of the code is a
 * cross-cutting page candidate that degree order can bury, so it is marked
 * rather than re-ranked — the order stays the documented degree contract.
 * `computeCoverage` is the pure, IO-injected
 * unit-test seam; `buildCoverageGraph` is its one on-disk adapter, shared by
 * every surface.
 *
 * The *graph* half of that adapter is not built here: {@link loadImportGraph}
 * (`code-graph/graph-source`, COD-197) is the single acquisition Module the
 * bootstrap shares, so Areas and Coverage cannot resolve specifiers
 * differently. It caches in process and on disk because it is the expensive
 * half — one tree-sitter parse per tracked file. The routing map is
 * deliberately **not** cached: it moves every time an agent writes a page, and
 * it is one JSON read.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { LruMap } from "@/lib/util/memo";
import { processGlobal } from "@/lib/util/process-global";
import { systemGit, type GitPort } from "@/lib/git";
import type { ImportEdge } from "@/lib/code/graph/imports";
import { loadImportGraph } from "@/lib/wiki/code-graph/graph-source";
import { rankLoadBearing } from "@/lib/code/graph/god-nodes";
import { rankBridges } from "@/lib/code/graph/bridges";
import {
  loadOrBuildRoutingMap,
  loadOrBuildRoutingMapReadOnly,
  type RoutingMap,
} from "@/lib/wiki/store/routing-map";
import { roleOf } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";

export type CoverageTier = "unmapped" | "mapped" | "documented";

/** A page as coverage points at it — enough to render a link. */
type CoveragePageStub = {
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
  /** Normalized betweenness in [0, 1] (barrels and isolated files score 0). */
  betweenness: number;
  /**
   * Among the top {@link bridgeCount} files of the universe by betweenness.
   * A marker only: it never changes the row's place in the degree order.
   * On a graph past `rankBridges`' source cap the ranking is sampled, so the
   * set is indicative there rather than exact.
   */
  bridge: boolean;
  area: CoveragePageStub | null;
};

/**
 * How many files of a universe count as bridges: the top 5% by betweenness,
 * at least 10. A share rather than a score cutoff, because normalized
 * betweenness shrinks as a graph grows, so no fixed threshold means the same
 * thing on a small repository and a large one.
 */
export function bridgeCount(universeSize: number): number {
  return Math.max(10, Math.ceil(universeSize * 0.05));
}

/** The report's bridge gaps, strongest seam first — what degree order may bury. */
export function bridgeGaps(report: CoverageReport): CoverageGap[] {
  return report.gaps
    .filter((g) => g.bridge)
    .sort((a, b) => b.betweenness - a.betweenness || a.path.localeCompare(b.path));
}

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

// The degree index is an implementation detail of server-side map rendering,
// not part of the report/MCP wire model. A WeakMap keeps it attached to the
// exact report snapshot without serializing a Map as `{}` or copying a large
// index into every coverage response.
const coverageDegreeByReport = new WeakMap<CoverageReport, ReadonlyMap<string, number>>();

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
  const bridgeRanking = rankBridges(universe, edges, { limit: universe.length }).bridges;
  const betweennessByFile = new Map(bridgeRanking.map((b) => [b.file, b.betweenness]));
  const bridgeFiles = new Set(
    bridgeRanking.slice(0, bridgeCount(universe.length)).map((b) => b.file),
  );
  const gaps: CoverageGap[] = files
    .filter((f): f is FileCoverage & { tier: "unmapped" | "mapped" } =>
      f.tier !== "documented",
    )
    .map((f) => ({
      path: f.path,
      tier: f.tier,
      degree: degreeByFile.get(f.path) ?? 0,
      betweenness: betweennessByFile.get(f.path) ?? 0,
      bridge: bridgeFiles.has(f.path),
      area: f.area,
    }))
    .sort((a, b) => b.degree - a.degree || a.path.localeCompare(b.path));

  const report = { totals, areas, files, gaps } satisfies CoverageReport;
  coverageDegreeByReport.set(report, degreeByFile);
  return report;
}

/** Return the exact barrel-pruned degree index used to produce a report. */
export function loadBearingDegreeFor(
  report: CoverageReport,
  universe: readonly string[],
  edges: readonly ImportEdge[],
): ReadonlyMap<string, number> {
  const attached = coverageDegreeByReport.get(report);
  if (attached) return attached;
  return new Map(
    rankLoadBearing(universe, edges, { limit: universe.length }).map((group) => [
      group.file,
      group.degree,
    ]),
  );
}

/**
 * A Coverage Map page builds one exact graph snapshot on its initial render.
 * Drill-down requests carry this opaque handle instead of rebuilding the
 * repository graph (and re-running git identity) for every click.  Handles
 * are deliberately bounded and short-lived: a stale one simply causes the
 * API to build a fresh graph and return a replacement handle.
 */
const COVERAGE_SESSION_MAX = 8;
const COVERAGE_SESSION_TTL_MS = 5 * 60 * 1000;
type CoverageGraphSession = {
  graph: CoverageGraph;
  cwd: string;
  wikiDir: string;
  expiresAt: number;
};
// An LruMap is safe here although its class is per bundle: every route uses
// the one instance only through its own methods, never an `instanceof`.
const coverageSessions = processGlobal(
  "coverage.graph-sessions",
  () => new LruMap<string, CoverageGraphSession>(COVERAGE_SESSION_MAX),
);

export function createCoverageGraphSnapshot(
  graph: CoverageGraph,
  target: Pick<WikiTarget, "cwd" | "wikiDir">,
): string {
  const token = randomUUID();
  coverageSessions.set(token, {
    graph,
    cwd: resolve(target.cwd),
    wikiDir: resolve(target.wikiDir),
    expiresAt: Date.now() + COVERAGE_SESSION_TTL_MS,
  });
  return token;
}

export function getCoverageGraphSnapshot(
  token: string | null | undefined,
  target: Pick<WikiTarget, "cwd" | "wikiDir">,
): CoverageGraph | null {
  if (!token) return null;
  const session = coverageSessions.get(token);
  if (!session) return null;
  if (
    session.expiresAt <= Date.now() ||
    session.cwd !== resolve(target.cwd) ||
    session.wikiDir !== resolve(target.wikiDir)
  ) {
    coverageSessions.delete(token);
    return null;
  }
  // Refresh expiry while a user is actively drilling down (the `get` above
  // already refreshed recency).
  coverageSessions.set(token, {
    ...session,
    expiresAt: Date.now() + COVERAGE_SESSION_TTL_MS,
  });
  return session.graph;
}

export function _clearCoverageGraphSnapshots(): void {
  coverageSessions.clear();
}

/**
 * How a Coverage read reaches disk. `persist: false` builds a Routing map that
 * cannot be trusted in memory instead of rewriting `index.json` — a pure
 * reader's mode, which the Live endpoint always reads in.
 * `graphCacheDir` is where the import graph may keep its on-disk cache (the
 * wiki dir by default; null for none, as the endpoint's read-only mode asks).
 */
type CoverageReadOptions = {
  git?: GitPort;
  persist?: boolean;
  graphCacheDir?: string | null;
};

/** The {@link CoverageGraph}'s report alone; see {@link buildCoverageGraph}. */
export async function buildCoverageReport(
  target: WikiTarget,
  opts: CoverageReadOptions = {},
): Promise<CoverageReport> {
  return (await buildCoverageGraph(target, opts)).report;
}

/** The coverage report plus the graph inputs the planning-slice builder needs. */
export type CoverageGraph = {
  report: CoverageReport;
  edges: ImportEdge[];
  map: RoutingMap;
  /** Server-internal degree index shared by all map projections. */
  degreeByFile?: ReadonlyMap<string, number>;
};

/**
 * The on-disk Coverage adapter: enumerate the File universe at the target's
 * source root, build the import graph for gap ranking, and classify against
 * the wiki's routing map, returning the edges and map with the report — the
 * extra inputs `buildPlanningSlices` needs (COD-94). Every Coverage surface
 * (the reader routes, the Live endpoint's coverage op, Planning, Refresh
 * Areas) reads through it, choosing only {@link CoverageReadOptions}, so no
 * two can disagree about the graph.
 */
export async function buildCoverageGraph(
  target: WikiTarget,
  opts: CoverageReadOptions = {},
): Promise<CoverageGraph> {
  const { nodes, edges } = await loadImportGraph({
    cwd: target.cwd,
    wikiDir: opts.graphCacheDir === undefined ? target.wikiDir : opts.graphCacheDir,
    git: opts.git ?? systemGit,
  });
  const map =
    opts.persist === false
      ? await loadOrBuildRoutingMapReadOnly(target.wikiDir)
      : await loadOrBuildRoutingMap(target.wikiDir);
  const report = computeCoverage({ universe: nodes, edges, map });
  return {
    report,
    // The memo's arrays are shared; hand each caller its own to keep a caller
    // that sorts or appends from reaching into the next request's graph.
    edges: edges.slice(),
    map,
    degreeByFile: loadBearingDegreeFor(report, nodes, edges),
  };
}
