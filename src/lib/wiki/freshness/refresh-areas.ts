/**
 * Mechanical Refresh Areas planning (ADR-0030).
 *
 * Boundaries come only from the import graph:
 *   - assign keeps existing boundaries and attaches each Unmapped file to the
 *     Area with the strongest weighted connection;
 *   - re-cluster runs the authoritative Louvain partition and greedily matches
 *     communities back to existing Areas by Jaccard overlap so Page ids survive.
 *
 * This module is pure. Naming new Areas and writing an approved plan are
 * orchestration concerns layered on top.
 */

import type { PartitionOptions } from "@/lib/wiki/code-graph/cluster";
import { DEFAULT_MIN_CLUSTER_SIZE, partitionFiles } from "@/lib/wiki/code-graph/cluster";
import type { ImportEdge } from "@/lib/wiki/code-graph/imports";
import type { CoverageGraph } from "@/lib/wiki/coverage/coverage";
import { roleOf } from "@/lib/wiki/page/schema";

export type AreaRefreshStrategy = "assign" | "recluster";

export type AreaAssignment = {
  path: string;
  areaId: string;
  areaTitle: string;
  weight: number;
};

export type NewAreaDelta = {
  key: string;
  files: string[];
};

export type ReclusteredAreaDelta = {
  areaId: string;
  title: string;
  slug: string;
  files: string[];
  added: string[];
  removed: string[];
  overlap: number;
};

export type AreaSuccessor =
  | { kind: "existing"; areaId: string }
  | { kind: "new"; key: string };

export type DissolvedAreaDelta = {
  areaId: string;
  title: string;
  successor: AreaSuccessor | null;
};

export type PossiblyMisparentedPage = {
  pageId: string;
  title: string;
  slug: string;
  currentAreaId: string;
  currentAreaTitle: string;
  filesLeaving: string[];
  suggestedArea: AreaSuccessor | null;
};

export type AreaRefreshPlan = {
  strategy: AreaRefreshStrategy;
  beforeUnmapped: number;
  afterUnmapped: number;
  assignments: AreaAssignment[];
  newAreas: NewAreaDelta[];
  reclusteredAreas: ReclusteredAreaDelta[];
  dissolvedAreas: DissolvedAreaDelta[];
  possiblyMisparentedPages: PossiblyMisparentedPage[];
};

/** Test/telemetry seam for proving assignment traversal stays near-linear. */
export type AreaAssignmentObserver = {
  onNeighbourVisit?: () => void;
  onFrontierItem?: () => void;
};

type ExistingArea = {
  id: string;
  title: string;
  slug: string;
  files: string[];
};

function existingAreas(graph: CoverageGraph): ExistingArea[] {
  const universe = new Set(graph.report.files.map((file) => file.path));
  return graph.map.pages
    .filter((page) => roleOf(page) === "area")
    .map((page) => ({
      id: page.id,
      title: page.title,
      slug: page.slug,
      files: page.references.filter((path) => universe.has(path)).sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function edgeWeightsByFile(
  edges: readonly ImportEdge[],
): Map<string, Map<string, number>> {
  const weights = new Map<string, Map<string, number>>();
  const add = (from: string, to: string, weight: number) => {
    const row = weights.get(from) ?? new Map<string, number>();
    row.set(to, (row.get(to) ?? 0) + weight);
    weights.set(from, row);
  };
  for (const edge of edges) {
    add(edge.from, edge.to, edge.weight);
    add(edge.to, edge.from, edge.weight);
  }
  return weights;
}

function connectedComponents(
  files: readonly string[],
  edges: readonly ImportEdge[],
): string[][] {
  const members = new Set(files);
  const adjacent = new Map<string, Set<string>>(
    files.map((file) => [file, new Set<string>()]),
  );
  for (const edge of edges) {
    if (!members.has(edge.from) || !members.has(edge.to)) continue;
    adjacent.get(edge.from)!.add(edge.to);
    adjacent.get(edge.to)!.add(edge.from);
  }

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
      for (const next of adjacent.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    components.push(component.sort());
  }
  return components.sort(
    (a, b) => b.length - a.length || a[0].localeCompare(b[0]),
  );
}

function setOverlap(a: readonly string[], b: readonly string[]): number {
  const right = new Set(b);
  let overlap = 0;
  for (const value of a) if (right.has(value)) overlap++;
  return overlap;
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  const overlap = setOverlap(a, b);
  if (overlap === 0) return 0;
  return overlap / (new Set([...a, ...b]).size || 1);
}

function difference(a: readonly string[], b: readonly string[]): string[] {
  const right = new Set(b);
  return a.filter((value) => !right.has(value)).sort();
}

function assignPlan(
  graph: CoverageGraph,
  areas: ExistingArea[],
  options: PartitionOptions,
  observer?: AreaAssignmentObserver,
): AreaRefreshPlan {
  const unmapped = graph.report.files
    .filter((file) => file.tier === "unmapped")
    .map((file) => file.path)
    .sort();
  const ownerByFile = new Map<string, ExistingArea>();
  for (const area of areas) {
    for (const file of area.files) ownerByFile.set(file, area);
  }
  const neighbours = edgeWeightsByFile(graph.edges);
  const assignments: AreaAssignment[] = [];
  const remaining = new Set(unmapped);
  const areaById = new Map(areas.map((area) => [area.id, area]));
  const totalsByFile = new Map<string, Map<string, number>>();

  // Seed the first frontier from existing ownership. Each unmapped adjacency
  // row is inspected once here; later rounds inspect only newly assigned
  // frontier rows, rather than rescanning and sorting the whole remaining set.
  let frontier: string[] = [];
  for (const path of unmapped) {
    const totals = new Map<string, number>();
    for (const [other, weight] of neighbours.get(path) ?? []) {
      observer?.onNeighbourVisit?.();
      const owner = ownerByFile.get(other);
      if (!owner) continue;
      totals.set(owner.id, (totals.get(owner.id) ?? 0) + weight);
    }
    if (totals.size === 0) continue;
    totalsByFile.set(path, totals);
    frontier.push(path);
  }

  // Preserve the old synchronous-round contract: every winner in one layer
  // is chosen from the same ownership snapshot, then the whole layer becomes
  // eligible to influence the next. This avoids path-order bias while making
  // a chain a single O(V+E) propagation rather than O(V²) global scans.
  while (frontier.length > 0) {
    frontier.sort();
    const round: { path: string; area: ExistingArea; weight: number }[] = [];
    for (const path of frontier) {
      observer?.onFrontierItem?.();
      if (!remaining.has(path)) continue;
      const totals = totalsByFile.get(path);
      if (!totals) continue;
      const ranked = [...totals]
        .map(([areaId, weight]) => ({ area: areaById.get(areaId)!, weight }))
        .sort(
          (a, b) =>
            b.weight - a.weight ||
            a.area.title.localeCompare(b.area.title) ||
            a.area.id.localeCompare(b.area.id),
        );
      const winner = ranked[0];
      if (winner) {
        round.push({
          path,
          area: winner.area,
          weight: winner.weight,
        });
      }
    }

    const next = new Set<string>();
    for (const winner of round) {
      remaining.delete(winner.path);
      ownerByFile.set(winner.path, winner.area);
      assignments.push({
        path: winner.path,
        areaId: winner.area.id,
        areaTitle: winner.area.title,
        weight: winner.weight,
      });
    }
    // Only after the full round is frozen may it influence unassigned files.
    for (const winner of round) {
      for (const [other, weight] of neighbours.get(winner.path) ?? []) {
        observer?.onNeighbourVisit?.();
        if (!remaining.has(other)) continue;
        const totals = totalsByFile.get(other) ?? new Map<string, number>();
        totals.set(winner.area.id, (totals.get(winner.area.id) ?? 0) + weight);
        totalsByFile.set(other, totals);
        next.add(other);
      }
    }
    frontier = [...next];
  }

  // A component below the Area size floor is not a cohering cluster
  // (ADR-0030): bootstrap's guardrails would never mint an Area that small
  // (ADR-0022), so it stays Unmapped for the Gap list to document instead.
  const minSize = options.minClusterSize ?? DEFAULT_MIN_CLUSTER_SIZE;
  const newAreas: NewAreaDelta[] = [];
  let leftUnmapped = 0;
  for (const files of connectedComponents([...remaining], graph.edges)) {
    if (files.length >= minSize) {
      newAreas.push({ key: `new-${newAreas.length}`, files });
    } else {
      leftUnmapped += files.length;
    }
  }
  return {
    strategy: "assign",
    beforeUnmapped: unmapped.length,
    afterUnmapped: leftUnmapped,
    assignments,
    newAreas,
    reclusteredAreas: [],
    dissolvedAreas: [],
    possiblyMisparentedPages: [],
  };
}

function reclusterPlan(
  graph: CoverageGraph,
  areas: ExistingArea[],
  options: PartitionOptions,
): AreaRefreshPlan {
  const universe = graph.report.files.map((file) => file.path).sort();
  const communities = partitionFiles(universe, graph.edges, options);
  const candidates = communities
    .flatMap((community, communityIndex) =>
      areas.map((area) => ({
        communityIndex,
        area,
        score: jaccard(community.files, area.files),
        overlap: setOverlap(community.files, area.files),
      })),
    )
    .filter((candidate) => candidate.overlap > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.overlap - a.overlap ||
        a.area.id.localeCompare(b.area.id) ||
        a.communityIndex - b.communityIndex,
    );

  const matchedCommunities = new Set<number>();
  const matchedAreas = new Set<string>();
  const areaByCommunity = new Map<number, ExistingArea>();
  for (const candidate of candidates) {
    if (
      matchedCommunities.has(candidate.communityIndex) ||
      matchedAreas.has(candidate.area.id)
    ) {
      continue;
    }
    matchedCommunities.add(candidate.communityIndex);
    matchedAreas.add(candidate.area.id);
    areaByCommunity.set(candidate.communityIndex, candidate.area);
  }

  const newAreas: NewAreaDelta[] = [];
  const newKeyByCommunity = new Map<number, string>();
  for (let i = 0; i < communities.length; i++) {
    if (matchedCommunities.has(i)) continue;
    const key = `new-${newAreas.length}`;
    newKeyByCommunity.set(i, key);
    newAreas.push({ key, files: communities[i].files.slice().sort() });
  }

  const reclusteredAreas: ReclusteredAreaDelta[] = [];
  for (let i = 0; i < communities.length; i++) {
    const area = areaByCommunity.get(i);
    if (!area) continue;
    const files = communities[i].files.slice().sort();
    reclusteredAreas.push({
      areaId: area.id,
      title: area.title,
      slug: area.slug,
      files,
      added: difference(files, area.files),
      removed: difference(area.files, files),
      overlap: jaccard(files, area.files),
    });
  }
  reclusteredAreas.sort((a, b) => a.title.localeCompare(b.title));

  const dissolvedAreas: DissolvedAreaDelta[] = areas
    .filter((area) => !matchedAreas.has(area.id))
    .map((area) => {
      let bestCommunity = -1;
      let bestOverlap = 0;
      for (let i = 0; i < communities.length; i++) {
        const overlap = setOverlap(area.files, communities[i].files);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestCommunity = i;
        }
      }
      const existing = areaByCommunity.get(bestCommunity);
      const newKey = newKeyByCommunity.get(bestCommunity);
      const successor: AreaSuccessor | null = existing
        ? { kind: "existing", areaId: existing.id }
        : newKey
          ? { kind: "new", key: newKey }
          : null;
      return { areaId: area.id, title: area.title, successor };
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  const ownerByFile = new Map<string, AreaSuccessor>();
  for (let i = 0; i < communities.length; i++) {
    const existing = areaByCommunity.get(i);
    const newKey = newKeyByCommunity.get(i);
    const owner: AreaSuccessor | null = existing
      ? { kind: "existing", areaId: existing.id }
      : newKey
        ? { kind: "new", key: newKey }
        : null;
    if (!owner) continue;
    for (const file of communities[i].files) ownerByFile.set(file, owner);
  }
  const existingById = new Map(areas.map((area) => [area.id, area]));
  const possiblyMisparentedPages: PossiblyMisparentedPage[] = graph.map.pages
    .filter(
      (page) =>
        roleOf(page) === "content" &&
        page.parent !== null &&
        existingById.has(page.parent),
    )
    .flatMap((page) => {
      const currentArea = existingById.get(page.parent!)!;
      const filesLeaving = page.references
        .filter((file) => {
          const owner = ownerByFile.get(file);
          return (
            owner &&
            (owner.kind !== "existing" || owner.areaId !== currentArea.id)
          );
        })
        .sort();
      if (filesLeaving.length === 0) return [];

      const targetCounts = new Map<string, { target: AreaSuccessor; count: number }>();
      for (const file of filesLeaving) {
        const target = ownerByFile.get(file);
        if (!target) continue;
        const key =
          target.kind === "existing"
            ? `existing:${target.areaId}`
            : `new:${target.key}`;
        const current = targetCounts.get(key);
        targetCounts.set(key, {
          target,
          count: (current?.count ?? 0) + 1,
        });
      }
      const suggestedArea =
        [...targetCounts.values()].sort(
          (a, b) =>
            b.count - a.count ||
            JSON.stringify(a.target).localeCompare(JSON.stringify(b.target)),
        )[0]?.target ?? null;
      return [
        {
          pageId: page.id,
          title: page.title,
          slug: page.slug,
          currentAreaId: currentArea.id,
          currentAreaTitle: currentArea.title,
          filesLeaving,
          suggestedArea,
        },
      ];
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    strategy: "recluster",
    beforeUnmapped: graph.report.totals.unmapped,
    afterUnmapped: 0,
    assignments: [],
    newAreas,
    reclusteredAreas,
    dissolvedAreas,
    possiblyMisparentedPages,
  };
}

export function buildAreaRefreshPlan(
  graph: CoverageGraph,
  strategy: AreaRefreshStrategy,
  partitionOptions: PartitionOptions = {},
  observer?: AreaAssignmentObserver,
): AreaRefreshPlan {
  const areas = existingAreas(graph);
  return strategy === "assign"
    ? assignPlan(graph, areas, partitionOptions, observer)
    : reclusterPlan(graph, areas, partitionOptions);
}
