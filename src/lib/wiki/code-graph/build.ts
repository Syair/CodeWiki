/**
 * Code-graph partition layer (ADR-0022, COD-37) — the internal seams beneath the
 * `bootstrapCodeGraph` facade (`area-outline.ts`, COD-46). Lists the target
 * repo's tracked source files, builds the weighted import graph (COD-34), runs
 * the authoritative Louvain partition (`cluster.ts`), and persists the result as
 * the `.codewiki/.clusters.json` artifact — the stable `area → files` mapping.
 *
 * The artifact is written for audit and future re-clustering: Round-1 naming
 * (COD-38) consumes the in-memory Areas, and Round-2 scoping (COD-39) recovers
 * an Area's files from its overview page's own citations
 * (`areaFilesFromReferences`), not from the artifact. `computeAreas` (IO
 * injected via `read`) is the unit-test seam; `buildCodeGraphAreas` is its
 * on-disk adapter.
 */

import { readFile, mkdir } from "node:fs/promises";
import type { GitPort } from "@/lib/git";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { clustersPath } from "@/lib/wiki/runtime/layout";
import {
  buildImportEdges,
  type ImportEdge,
  type ModuleResolutionOptions,
} from "./imports";
import { loadImportGraph } from "./graph-source";
import { partitionFiles, type Area, type PartitionOptions } from "./cluster";
import { rankLoadBearing, type GodNode } from "./god-nodes";
import { findImportCycles, type ImportCycle } from "./cycles";

/** Persisted artifact: the authoritative file→Area partition for this repo. */
export type ClusterArtifact = {
  version: 1;
  generatedAt: string;
  /** Number of source files that became graph nodes. */
  fileCount: number;
  areas: Area[];
};

export { CLUSTERS_FILE } from "@/lib/wiki/runtime/layout";
// The File universe walk moved to the canonical acquisition Module (COD-197).
export { listTrackedFiles } from "./graph-source";

export type CodeGraphBuildOptions = PartitionOptions &
  ModuleResolutionOptions & {
    /** Maximum concurrent bounded source read/extraction tasks for the cold graph. */
    importConcurrency?: number;
  };

/** The Areas plus the two architectural signals mined from the same graph. */
export type CodeGraphPartition = {
  areas: Area[];
  fileCount: number;
  godNodes: GodNode[];
  cycles: ImportCycle[];
};

/** Progress emitted while the repository graph is prepared for bootstrap. */
export type CodeGraphProgress = {
  stage: "indexing" | "clustering";
  completed?: number;
  total?: number;
  activeUnits?: string[];
};


/**
 * The heart of the bootstrap, IO injected for testability: given the file list
 * and a reader, build edges, partition into Areas, and mine the same import graph
 * for two architectural signals — the load-bearing files (COD-51) and the import
 * cycles (COD-50). `godNodes`/`cycles` are offered to page selection, the Overview
 * and per-Area warnings; threading them into the naming prompt is a follow-up.
 */
export async function computeAreas(
  files: readonly string[],
  read: (path: string) => Promise<string>,
  opts: CodeGraphBuildOptions = {},
  onProgress?: (progress: CodeGraphProgress) => void,
): Promise<CodeGraphPartition> {
  const { nodes, edges } = await buildImportEdges(files, read, {
    alias: opts.alias,
    baseUrl: opts.baseUrl,
    paths: opts.paths,
    concurrency: opts.importConcurrency,
    onFileProgress: ({ completed, total }) =>
      onProgress?.({
        stage: "indexing",
        completed,
        total,
        activeUnits: [],
      }),
  });
  return partitionGraph(nodes, edges, opts, onProgress);
}

/**
 * Everything downstream of the edges. Both the injected seam and the on-disk
 * adapter fold here, so a graph acquired through the canonical Module
 * (COD-197) and one built from injected sources become Areas identically.
 */
function partitionGraph(
  nodes: readonly string[],
  edges: readonly ImportEdge[],
  opts: CodeGraphBuildOptions,
  onProgress?: (progress: CodeGraphProgress) => void,
): CodeGraphPartition {
  onProgress?.({ stage: "clustering", completed: 0, total: 1 });
  // An edgeless graph has no evidence for Areas.  Keep partitionFiles' pure
  // singleton folding behaviour for refresh callers, but bootstrap must stop
  // before that fallback can fabricate one Area from unrelated files.
  const areas = edges.length === 0 ? [] : partitionFiles(nodes, edges, opts);
  const godNodes = rankLoadBearing(nodes, edges);
  const cycles = findImportCycles(edges);
  onProgress?.({ stage: "clustering", completed: 1, total: 1, activeUnits: [] });
  return { areas, fileCount: nodes.length, godNodes, cycles };
}

/**
 * Run the full bootstrap against a real repo on disk. The graph itself comes
 * from the canonical acquisition Module (COD-197) — same File universe, same
 * tsconfig/jsconfig resolution, and the same caches live Coverage reads — so
 * the partition can never be drawn on edges Coverage cannot see. `wikiDir` is
 * where the shared graph artifact is persisted; omit it and the build simply
 * skips the disk half.
 */
export async function buildCodeGraphAreas(input: {
  cwd: string;
  /** Where the shared graph artifact lives; omit to skip the disk half. */
  wikiDir?: string;
  git?: GitPort;
  options?: CodeGraphBuildOptions;
  onProgress?: (progress: CodeGraphProgress) => void;
}): Promise<CodeGraphPartition> {
  const opts = input.options ?? {};
  input.onProgress?.({ stage: "indexing", completed: 0 });
  const { nodes, edges } = await loadImportGraph({
    cwd: input.cwd,
    wikiDir: input.wikiDir ?? null,
    git: input.git,
    resolution: { alias: opts.alias, baseUrl: opts.baseUrl, paths: opts.paths },
    concurrency: opts.importConcurrency,
    onFileProgress: ({ completed, total }) =>
      input.onProgress?.({ stage: "indexing", completed, total, activeUnits: [] }),
  });
  return partitionGraph(nodes, edges, opts, input.onProgress);
}

export function toArtifact(areas: Area[], fileCount: number, now: Date): ClusterArtifact {
  return { version: 1, generatedAt: now.toISOString(), fileCount, areas };
}

export async function writeClustersArtifact(
  wikiDir: string,
  artifact: ClusterArtifact,
): Promise<void> {
  await mkdir(wikiDir, { recursive: true });
  // Atomic: `bootstrap-cache` fingerprints these exact bytes, so a torn write
  // is a permanent bootstrap miss, not a recoverable one.
  await atomicReplace(clustersPath(wikiDir), JSON.stringify(artifact, null, 2) + "\n");
}

export async function readClustersArtifact(
  wikiDir: string,
): Promise<ClusterArtifact | null> {
  try {
    return JSON.parse(await readFile(clustersPath(wikiDir), "utf8")) as ClusterArtifact;
  } catch {
    return null;
  }
}
