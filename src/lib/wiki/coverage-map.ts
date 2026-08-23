/**
 * Bounded, progressively-disclosed projections of the live Coverage graph.
 *
 * The repository view follows the navigation forest when it can: Categories
 * aggregate their child Areas, unparented Areas stay at the root, and files no
 * Area claims collect under "Outside Areas". Drilling never sends the whole
 * file graph to the client. An Area with a small file set opens directly to
 * files; a large Area inserts one view-only path community layer first.
 */

import type {
  CoverageGraph,
  CoverageTier,
  FileCoverage,
} from "@/lib/wiki/coverage";
import { loadBearingDegreeFor } from "@/lib/wiki/coverage";
import type { ImportEdge } from "@/lib/wiki/code-graph/imports";
import { roleOf } from "@/lib/wiki/schema";

export const DIRECT_FILE_LIMIT = 36;
const MAX_DRAWN_EDGES = 72;

// Instrumentation is intentionally test-only: community grouping is pure, but
// a drill-down should not rebuild its parent grouping as a hidden side effect.
let communityGroupCallsForTests: number | null = null;

export function _coverageMapCommunityGroupCallsForTests(reset = false): number {
  if (reset) communityGroupCallsForTests = 0;
  return communityGroupCallsForTests ?? 0;
}

export function _disableCoverageMapCommunityGroupCallsForTests(): void {
  communityGroupCallsForTests = null;
}

/** Instrumentation for the one-pass membership build (COD-176). */
let membershipPassesForTests: number | null = null;

export function _coverageMapMembershipPassesForTests(reset = false): number {
  if (reset) membershipPassesForTests = 0;
  return membershipPassesForTests ?? 0;
}

export type CoverageMapCounts = Record<CoverageTier, number>;
export type CoverageMapTier = CoverageTier;
export type CoverageMapNodeKind =
  | "category"
  | "area"
  | "outside"
  | "community"
  | "file";

export type CoverageMapNode = {
  id: string;
  parentId: string | null;
  kind: CoverageMapNodeKind;
  title: string;
  subtitle: string;
  fileCount: number;
  counts: CoverageMapCounts;
  /** Import-graph degree for a file, or the maximum file degree in a group. */
  degree: number;
  navigable: boolean;
  path: string | null;
  areaTitle: string | null;
  areaUrl: string | null;
  planUrl: string | null;
  documentedBy: { title: string; url: string }[];
};

export type CoverageMapEdge = {
  source: string;
  target: string;
  weight: number;
};

export type CoverageMapLevel =
  | "repository"
  | "category"
  | "area"
  | "outside"
  | "community";

export type CoverageMapView = {
  /** Opaque server snapshot handle for subsequent drill-down requests. */
  snapshotToken?: string;
  level: CoverageMapLevel;
  focusId: string | null;
  title: string;
  description: string;
  totals: CoverageMapCounts & { files: number };
  nodes: CoverageMapNode[];
  edges: CoverageMapEdge[];
};

type InternalNode = CoverageMapNode & { files: string[] };

type MapContext = {
  graph: CoverageGraph;
  files: Map<string, FileCoverage>;
  degree: Map<string, number>;
  areaEntries: Map<string, CoverageGraph["map"]["pages"][number]>;
  categoryEntries: Map<string, CoverageGraph["map"]["pages"][number]>;
  /** Node id → the files it owns. Built once per request, in one pass. */
  aggregateFiles: Map<string, string[]>;
  /** Aggregate node id → its community level, computed at most once. */
  communities: Map<string, InternalNode[]>;
};

const emptyCounts = (): CoverageMapCounts => ({
  documented: 0,
  mapped: 0,
  unmapped: 0,
});

function context(graph: CoverageGraph): MapContext {
  const files = new Map(graph.report.files.map((file) => [file.path, file]));
  // `computeCoverage` already ranked the graph once with the barrel/noise
  // policy. Reuse that exact result for map sizing so the visual and Gap list
  // cannot disagree. Fixtures that construct a report by hand retain a pure
  // fallback for compatibility; production graphs always carry the map.
  const degree = new Map(
    graph.degreeByFile ??
      loadBearingDegreeFor(
        graph.report,
        graph.report.files.map((file) => file.path),
        graph.edges,
      ),
  );
  for (const file of graph.report.files) {
    if (!degree.has(file.path)) degree.set(file.path, 0);
  }

  const areaEntries = new Map<string, CoverageGraph["map"]["pages"][number]>();
  const categoryEntries = new Map<string, CoverageGraph["map"]["pages"][number]>();
  for (const page of graph.map.pages) {
    const role = roleOf(page);
    if (role === "area") areaEntries.set(page.id, page);
    if (role === "category") categoryEntries.set(page.id, page);
  }
  // Node-to-file membership, built in **one** pass (COD-176). This used to run
  // `report.files.filter(...)` once per Area, so a repository with many Areas
  // re-walked the whole file list for each of them — at every zoom level,
  // because the context was rebuilt per request and never reused.
  if (membershipPassesForTests !== null) membershipPassesForTests += 1;
  const aggregateFiles = new Map<string, string[]>();
  aggregateFiles.set("outside:all", []);
  for (const areaId of areaEntries.keys()) aggregateFiles.set(`area:${areaId}`, []);
  for (const file of graph.report.files) {
    const owner = file.area ? `area:${file.area.id}` : "outside:all";
    // A file claimed by an Area with no Page entry belongs to no map node; it
    // is still counted by the repository projection's own file list.
    aggregateFiles.get(owner)?.push(file.path);
  }
  return {
    graph,
    files,
    degree,
    areaEntries,
    categoryEntries,
    aggregateFiles,
    communities: new Map(),
  };
}

function countsFor(ctx: MapContext, paths: readonly string[]): CoverageMapCounts {
  const counts = emptyCounts();
  for (const path of paths) {
    const file = ctx.files.get(path);
    if (file) counts[file.tier] += 1;
  }
  return counts;
}

function totalsFor(ctx: MapContext, paths: readonly string[]) {
  return { files: paths.length, ...countsFor(ctx, paths) };
}

function maxDegree(ctx: MapContext, paths: readonly string[]): number {
  let max = 0;
  for (const path of paths) max = Math.max(max, ctx.degree.get(path) ?? 0);
  return max;
}

function groupNode(
  ctx: MapContext,
  input: {
    id: string;
    parentId?: string | null;
    kind: Exclude<CoverageMapNodeKind, "file">;
    title: string;
    files: string[];
    subtitle?: string;
    areaTitle?: string | null;
    areaUrl?: string | null;
    planUrl?: string | null;
  },
): InternalNode {
  const counts = countsFor(ctx, input.files);
  const subtitle =
    input.subtitle ??
    `${counts.documented} of ${input.files.length} documented`;
  return {
    id: input.id,
    parentId: input.parentId ?? null,
    kind: input.kind,
    title: input.title,
    subtitle,
    fileCount: input.files.length,
    counts,
    degree: maxDegree(ctx, input.files),
    navigable: true,
    path: null,
    areaTitle: input.areaTitle ?? null,
    areaUrl: input.areaUrl ?? null,
    planUrl: input.planUrl ?? null,
    documentedBy: [],
    files: [...input.files].sort(),
  };
}

function areaNode(ctx: MapContext, areaId: string, parentId: string | null): InternalNode | null {
  const entry = ctx.areaEntries.get(areaId);
  if (!entry) return null;
  const files = ctx.aggregateFiles.get(`area:${areaId}`) ?? [];
  if (files.length === 0) return null;
  return groupNode(ctx, {
    id: `area:${areaId}`,
    parentId,
    kind: "area",
    title: entry.title,
    files,
    areaTitle: entry.title,
    areaUrl: entry.url,
    planUrl: `/wiki/plan?scope=area&slug=${encodeURIComponent(entry.slug)}`,
  });
}

function repositoryGroups(ctx: MapContext): InternalNode[] {
  const areasByCategory = new Map<string, string[]>();
  const rootAreas: string[] = [];
  for (const [areaId, area] of ctx.areaEntries) {
    if (area.parent && ctx.categoryEntries.has(area.parent)) {
      const ids = areasByCategory.get(area.parent) ?? [];
      ids.push(areaId);
      areasByCategory.set(area.parent, ids);
    } else {
      rootAreas.push(areaId);
    }
  }

  const nodes: InternalNode[] = [];
  for (const [categoryId, areaIds] of areasByCategory) {
    const entry = ctx.categoryEntries.get(categoryId);
    if (!entry) continue;
    const areaSet = new Set(areaIds);
    const files = ctx.graph.report.files
      .filter((file) => file.area && areaSet.has(file.area.id))
      .map((file) => file.path);
    if (files.length === 0) continue;
    nodes.push(
      groupNode(ctx, {
        id: `category:${categoryId}`,
        kind: "category",
        title: entry.title,
        files,
        subtitle: `${areaIds.length} Area${areaIds.length === 1 ? "" : "s"} · ${countsFor(ctx, files).documented} of ${files.length} documented`,
      }),
    );
  }

  for (const areaId of rootAreas) {
    const node = areaNode(ctx, areaId, null);
    if (node) nodes.push(node);
  }

  const outside = ctx.graph.report.files
    .filter((file) => file.area === null)
    .map((file) => file.path);
  if (outside.length > 0) {
    const outsideCounts = countsFor(ctx, outside);
    nodes.push(
      groupNode(ctx, {
        id: "outside:all",
        kind: "outside",
        title: "Outside Areas",
        files: outside,
        subtitle: `${outsideCounts.unmapped} unmapped · ${outsideCounts.documented} documented`,
        planUrl: "/wiki/plan?scope=coverage",
      }),
    );
  }

  return nodes.sort(
    (a, b) =>
      b.fileCount - a.fileCount || a.title.localeCompare(b.title),
  );
}

function aggregateEdges(
  edges: readonly ImportEdge[],
  nodes: readonly InternalNode[],
): CoverageMapEdge[] {
  const nodeByFile = new Map<string, string>();
  for (const node of nodes) {
    for (const path of node.files) nodeByFile.set(path, node.id);
  }

  const weights = new Map<string, number>();
  for (const edge of edges) {
    const source = nodeByFile.get(edge.from);
    const target = nodeByFile.get(edge.to);
    if (!source || !target || source === target) continue;
    const [a, b] = source < target ? [source, target] : [target, source];
    const key = `${a}\0${b}`;
    weights.set(key, (weights.get(key) ?? 0) + edge.weight);
  }

  return [...weights]
    .map(([key, weight]) => {
      const [source, target] = key.split("\0");
      return { source, target, weight };
    })
    .sort((a, b) => b.weight - a.weight || a.source.localeCompare(b.source))
    .slice(0, MAX_DRAWN_EDGES);
}

function publicNodes(nodes: readonly InternalNode[]): CoverageMapNode[] {
  return nodes.map((node) => ({
    id: node.id,
    parentId: node.parentId,
    kind: node.kind,
    title: node.title,
    subtitle: node.subtitle,
    fileCount: node.fileCount,
    counts: node.counts,
    degree: node.degree,
    navigable: node.navigable,
    path: node.path,
    areaTitle: node.areaTitle,
    areaUrl: node.areaUrl,
    planUrl: node.planUrl,
    documentedBy: node.documentedBy,
  }));
}

function view(
  ctx: MapContext,
  input: {
    level: CoverageMapLevel;
    focusId: string | null;
    title: string;
    description: string;
    files: string[];
    nodes: InternalNode[];
  },
): CoverageMapView {
  return {
    level: input.level,
    focusId: input.focusId,
    title: input.title,
    description: input.description,
    totals: totalsFor(ctx, input.files),
    nodes: publicNodes(input.nodes),
    edges: aggregateEdges(ctx.graph.edges, input.nodes).slice(
      0,
      input.level === "repository"
        ? 12
        : Math.max(12, Math.min(32, input.nodes.length * 2)),
    ),
  };
}

/** Initial, compact repository projection: Categories/Areas plus Outside Areas. */
export function buildCoverageMapOverview(graph: CoverageGraph): CoverageMapView {
  const ctx = context(graph);
  const nodes = repositoryGroups(ctx);
  return view(ctx, {
    level: "repository",
    focusId: null,
    title: "Coverage Map",
    description:
      "Start with the wiki's structural regions. Open a node to reveal only its next bounded level.",
    files: graph.report.files.map((file) => file.path),
    nodes,
  });
}

/**
 * A community node's id, carrying the aggregate it belongs to (COD-176).
 *
 * The parent used to travel as a separate query parameter the client echoed
 * back, which made a drill-down's Parent relationship client-supplied — and
 * left the server unable to resolve a community node from its id alone. The
 * id is minted here and parsed here; the title is hashed so the id stays short
 * and URL-safe, while the parent stays legible because it is what the server
 * needs to look the node up.
 */
function communityNodeId(parentId: string, title: string): string {
  return `community:${parentId}:${shortHash(title)}`;
}

/** The aggregate a community id belongs to, or null when it names none. */
function communityParentOf(nodeId: string): string | null {
  const rest = nodeId.slice("community:".length);
  const cut = rest.lastIndexOf(":");
  if (cut <= 0) return null;
  return rest.slice(0, cut);
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function directoryAtDepth(path: string, depth: number): string {
  const parts = path.split("/");
  const dirs = parts.slice(0, -1);
  if (dirs.length === 0) return "repository root";
  return dirs.slice(0, Math.min(depth, dirs.length)).join("/");
}

function commonDirectoryDepth(paths: readonly string[]): number {
  if (paths.length === 0) return 0;
  const dirs = paths.map((path) => path.split("/").slice(0, -1));
  let depth = 0;
  while (dirs.every((parts) => parts[depth] && parts[depth] === dirs[0][depth])) depth += 1;
  return depth;
}

function communityGroups(
  ctx: MapContext,
  parentId: string,
  paths: readonly string[],
): InternalNode[] {
  const memo = ctx.communities.get(parentId);
  if (memo) return memo;
  if (communityGroupCallsForTests !== null) communityGroupCallsForTests += 1;
  const buckets: { key: string; files: string[] }[] = [];
  const split = (files: string[], depth: number) => {
    if (files.length <= DIRECT_FILE_LIMIT) {
      buckets.push({ key: directoryAtDepth(files[0], depth), files });
      return;
    }
    const grouped = new Map<string, string[]>();
    for (const path of files) {
      const key = directoryAtDepth(path, depth);
      const group = grouped.get(key) ?? [];
      group.push(path);
      grouped.set(key, group);
    }
    if (grouped.size === 1 && depth < 6) {
      split(files, depth + 1);
      return;
    }
    for (const [key, group] of grouped) {
      if (group.length <= DIRECT_FILE_LIMIT) buckets.push({ key, files: group });
      else if (depth < 6) split(group, depth + 1);
      else {
        const sorted = [...group].sort();
        for (let index = 0; index < sorted.length; index += DIRECT_FILE_LIMIT) {
          const chunk = sorted.slice(index, index + DIRECT_FILE_LIMIT);
          buckets.push({
            key: `${key} · ${Math.floor(index / DIRECT_FILE_LIMIT) + 1}`,
            files: chunk,
          });
        }
      }
    }
  };

  split([...paths].sort(), Math.max(1, commonDirectoryDepth(paths) + 1));
  const nodes = buckets.map((bucket) =>
    groupNode(ctx, {
      id: communityNodeId(parentId, bucket.key),
      parentId,
      kind: "community",
      title: bucket.key,
      files: bucket.files,
    }),
  );
  const sorted = nodes.sort(
    (a, b) => b.fileCount - a.fileCount || a.title.localeCompare(b.title),
  );
  ctx.communities.set(parentId, sorted);
  return sorted;
}

function fileNodes(
  ctx: MapContext,
  parentId: string,
  paths: readonly string[],
): InternalNode[] {
  return [...paths]
    .sort(
      (a, b) =>
        (ctx.degree.get(b) ?? 0) - (ctx.degree.get(a) ?? 0) || a.localeCompare(b),
    )
    .slice(0, DIRECT_FILE_LIMIT)
    .map((path) => {
      const file = ctx.files.get(path)!;
      const parts = path.split("/");
      const title = parts.at(-1) ?? path;
      const directory = parts.slice(0, -1).join("/") || "repository root";
      return {
        id: `file:${path}`,
        parentId,
        kind: "file" as const,
        title,
        subtitle: directory,
        fileCount: 1,
        counts: {
          documented: file.tier === "documented" ? 1 : 0,
          mapped: file.tier === "mapped" ? 1 : 0,
          unmapped: file.tier === "unmapped" ? 1 : 0,
        },
        degree: ctx.degree.get(path) ?? 0,
        navigable: false,
        path,
        areaTitle: file.area?.title ?? null,
        areaUrl: file.area?.url ?? null,
        planUrl: file.area
          ? `/wiki/plan?scope=area&slug=${encodeURIComponent(file.area.slug)}`
          : "/wiki/plan?scope=coverage",
        documentedBy: file.documentedBy.map((page) => ({
          title: page.title,
          url: page.url,
        })),
        files: [path],
      };
    });
}

function categoryView(ctx: MapContext, nodeId: string): CoverageMapView | null {
  const categoryId = nodeId.slice("category:".length);
  const category = ctx.categoryEntries.get(categoryId);
  if (!category) return null;
  const nodes: InternalNode[] = [];
  for (const [areaId, area] of ctx.areaEntries) {
    if (area.parent !== categoryId) continue;
    const node = areaNode(ctx, areaId, nodeId);
    if (node) nodes.push(node);
  }
  const files = nodes.flatMap((node) => node.files);
  return view(ctx, {
    level: "category",
    focusId: nodeId,
    title: category.title,
    description: `${nodes.length} Area${nodes.length === 1 ? "" : "s"} grouped by reader meaning. Open an Area to inspect its code territory.`,
    files,
    nodes,
  });
}

function areaOrOutsideView(ctx: MapContext, nodeId: string): CoverageMapView | null {
  let title: string;
  let level: "area" | "outside";
  let files: string[];
  if (nodeId === "outside:all") {
    title = "Outside Areas";
    level = "outside";
    files = ctx.aggregateFiles.get("outside:all") ?? [];
  } else {
    const areaId = nodeId.slice("area:".length);
    const area = ctx.areaEntries.get(areaId);
    if (!area) return null;
    title = area.title;
    level = "area";
    files = ctx.aggregateFiles.get(`area:${areaId}`) ?? [];
  }

  const nodes =
    files.length > DIRECT_FILE_LIMIT
      ? communityGroups(ctx, nodeId, files)
      : fileNodes(ctx, nodeId, files);
  const noun = nodes[0]?.kind === "community" ? "communities" : "files";
  return view(ctx, {
    level,
    focusId: nodeId,
    title,
    description: `${files.length} source files. This scope opens as ${nodes.length} bounded ${noun}.`,
    files,
    nodes,
  });
}

function communityView(ctx: MapContext, nodeId: string): CoverageMapView | null {
  // Derived from the id, never taken from the request: a client that echoed a
  // wrong `parent` back could otherwise ask for a community of one Area under
  // the file set of another.
  const parentId = communityParentOf(nodeId);
  if (!parentId) return null;
  // Reuse the already-indexed parent file set. Calling areaOrOutsideView here
  // rebuilt the entire parent projection (counts, groups, and edges) before
  // rebuilding communities again for the selected node.
  const parentFiles = ctx.aggregateFiles.get(parentId);
  if (!parentFiles || parentFiles.length <= DIRECT_FILE_LIMIT) return null;
  const communities = communityGroups(ctx, parentId, parentFiles);
  const community = communities.find((node) => node.id === nodeId);
  if (!community) return null;
  const nodes = fileNodes(ctx, nodeId, community.files);
  return view(ctx, {
    level: "community",
    focusId: nodeId,
    title: community.title,
    description: `${community.files.length} files in this path community. Select a file for its Coverage details.`,
    files: community.files,
    nodes,
  });
}

/** Build the next bounded map level for a clicked aggregate node. */
export function buildCoverageMapView(
  graph: CoverageGraph,
  nodeId: string,
): CoverageMapView | null {
  const ctx = context(graph);
  if (nodeId.startsWith("category:")) return categoryView(ctx, nodeId);
  if (nodeId.startsWith("area:") || nodeId === "outside:all") {
    return areaOrOutsideView(ctx, nodeId);
  }
  if (nodeId.startsWith("community:")) return communityView(ctx, nodeId);
  return null;
}
