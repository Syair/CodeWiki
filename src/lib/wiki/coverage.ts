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

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { listTrackedFiles } from "@/lib/wiki/code-graph/build";
import {
  buildImportEdges,
  readImportSourceFile,
  type ImportEdge,
} from "@/lib/wiki/code-graph/imports";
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
  const read = (p: string) => readImportSourceFile(join(cwd, p));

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

  // Set false when the post-build snapshot contradicts `key`; the result is
  // still served, but must not be retained under a key it does not describe.
  let describesKey = true;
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
    // Double-snapshot validation: the build reads bytes *during* the walk,
    // while `key` and every memo entry's identity describe the snapshot taken
    // before it. A file edited in that window yields a graph — and a memo
    // entry — computed from bytes neither identity describes. Re-snapshot and
    // refuse to store anything the second snapshot contradicts:
    //
    // `post.key !== key` means some node file moved mid-build, so neither the
    // graph nor the memo describes `key`. Serving them to the current request
    // is right — it matches what an uncached build returns — but storing them
    // under `key` is not self-correcting: the moment the repo returns to that
    // state (an editor undo, a `git checkout --`, a branch bounce) the key
    // matches again and the wrong graph is served, with no rebuild to correct
    // it. So a contradicted build is served and discarded, artifact and
    // process cache alike. The key covers every node identity, which is why
    // this one comparison subsumes per-entry validation.
    //
    // A null second snapshot counts as disagreement: unverifiable is not
    // verified. Residual window — a file changed *and* reverted between the
    // two snapshots of one build — is undetectable from here and accepted as
    // microscopic. Costs one extra git call, on the rebuild path only.
    const post = await importGraphContentIdentity(cwd, git);
    if (post === null || post.key !== key) {
      describesKey = false;
      return { nodes, edges };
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
  const forget = () => {
    if (graphCache.get(key) === pending) graphCache.delete(key);
  };
  pending.then(
    () => {
      if (!describesKey) forget();
    },
    // Never cache a failed walk — a transient read error must be retried.
    forget,
  );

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
type CoverageGlobal = typeof globalThis & { [key: symbol]: unknown };
const COVERAGE_SESSION_KEY = Symbol.for("codewiki.coverage.graph-sessions");
const coverageGlobal = globalThis as CoverageGlobal;
const coverageSessions =
  (coverageGlobal[COVERAGE_SESSION_KEY] as
    | Map<string, CoverageGraphSession>
    | undefined) ??
  (() => {
    const sessions = new Map<string, CoverageGraphSession>();
    coverageGlobal[COVERAGE_SESSION_KEY] = sessions;
    return sessions;
  })();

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
  while (coverageSessions.size > COVERAGE_SESSION_MAX) {
    const oldest = coverageSessions.keys().next().value;
    if (oldest === undefined) break;
    coverageSessions.delete(oldest);
  }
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
  // Refresh recency and expiry while a user is actively drilling down.
  coverageSessions.delete(token);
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
  /** Server-internal degree index shared by all map projections. */
  degreeByFile?: ReadonlyMap<string, number>;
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
