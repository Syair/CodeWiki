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

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { clustersPath } from "@/lib/wiki/layout";
import {
  buildImportEdges,
  loadModuleResolutionConfig,
  readImportSourceFile,
  type ModuleResolutionOptions,
} from "./imports";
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

export { CLUSTERS_FILE } from "@/lib/wiki/layout";

export type CodeGraphBuildOptions = PartitionOptions &
  ModuleResolutionOptions & {
    /** Maximum concurrent bounded source read/extraction tasks for the cold graph. */
    importConcurrency?: number;
  };

/** Progress emitted while the repository graph is prepared for bootstrap. */
export type CodeGraphProgress = {
  stage: "indexing" | "clustering";
  completed?: number;
  total?: number;
  activeUnits?: string[];
};

/**
 * List the repo's tracked files (relative, POSIX). Prefers `git ls-files` so we
 * inherit `.gitignore`; the import resolver and exclude set filter the rest.
 * Returns [] if the directory isn't a git repo or git is unavailable — callers
 * treat that as "nothing to cluster".
 */
export async function listTrackedFiles(
  cwd: string,
  git: GitPort = systemGit,
): Promise<string[]> {
  return (await git.listFiles(cwd)) ?? [];
}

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
): Promise<{ areas: Area[]; fileCount: number; godNodes: GodNode[]; cycles: ImportCycle[] }> {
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

/** Run the full bootstrap against a real repo on disk. */
export async function buildCodeGraphAreas(
  cwd: string,
  opts: CodeGraphBuildOptions = {},
  onProgress?: (progress: CodeGraphProgress) => void,
): Promise<{ areas: Area[]; fileCount: number; godNodes: GodNode[]; cycles: ImportCycle[] }> {
  onProgress?.({ stage: "indexing", completed: 0 });
  const files = await listTrackedFiles(cwd);
  const config = await loadModuleResolutionConfig(cwd);
  const resolution = {
    ...opts,
    baseUrl: opts.baseUrl ?? config.baseUrl,
    paths: opts.paths ?? config.paths,
  };
  const result = await computeAreas(
    files,
    (p) => readImportSourceFile(join(cwd, p)),
    resolution,
    onProgress,
  );
  return result;
}

export function toArtifact(areas: Area[], fileCount: number, now: Date): ClusterArtifact {
  return { version: 1, generatedAt: now.toISOString(), fileCount, areas };
}

export async function writeClustersArtifact(
  wikiDir: string,
  artifact: ClusterArtifact,
): Promise<void> {
  await mkdir(wikiDir, { recursive: true });
  await writeFile(clustersPath(wikiDir), JSON.stringify(artifact, null, 2) + "\n", "utf8");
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
