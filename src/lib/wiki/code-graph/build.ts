/**
 * Code-graph bootstrap orchestration (ADR-0022, COD-37).
 *
 * Lists the target repo's tracked source files, builds the weighted import
 * graph (COD-34), runs the authoritative Louvain partition (`cluster.ts`), and
 * persists the result as the `.codewiki/.clusters.json` artifact — the stable
 * `area → files` mapping that Round-1 naming (COD-38) and Round-2 scoping
 * (COD-39) both read.
 */

import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildImportEdges } from "./imports";
import { partitionFiles, type Area, type PartitionOptions } from "./cluster";

const execFileAsync = promisify(execFile);

/** Persisted artifact: the authoritative file→Area partition for this repo. */
export type ClusterArtifact = {
  version: 1;
  generatedAt: string;
  /** Number of source files that became graph nodes. */
  fileCount: number;
  areas: Area[];
};

export const CLUSTERS_FILE = ".clusters.json";

function clustersPath(wikiDir: string): string {
  return join(wikiDir, CLUSTERS_FILE);
}

/**
 * List the repo's tracked files (relative, POSIX). Prefers `git ls-files` so we
 * inherit `.gitignore`; the import resolver and exclude set filter the rest.
 * Returns [] if the directory isn't a git repo or git is unavailable — callers
 * treat that as "nothing to cluster".
 */
export async function listTrackedFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["ls-files"], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The heart of the bootstrap, IO injected for testability: given the file list
 * and a reader, build edges and partition into Areas.
 */
export async function computeAreas(
  files: readonly string[],
  read: (path: string) => Promise<string>,
  opts: PartitionOptions & { alias?: Record<string, string> } = {},
): Promise<{ areas: Area[]; fileCount: number }> {
  const { nodes, edges } = await buildImportEdges(files, read, { alias: opts.alias });
  const areas = partitionFiles(nodes, edges, opts);
  return { areas, fileCount: nodes.length };
}

/** Run the full bootstrap against a real repo on disk. */
export async function buildCodeGraphAreas(
  cwd: string,
  opts: PartitionOptions & { alias?: Record<string, string> } = {},
): Promise<{ areas: Area[]; fileCount: number }> {
  const files = await listTrackedFiles(cwd);
  return computeAreas(files, (p) => readFile(join(cwd, p), "utf8"), opts);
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

/**
 * Build the partition and persist it. Returns the artifact written. Takes both
 * the source root (`cwd`, for listing/reading repo files) and the wiki output
 * dir (`wikiDir`, where `.clusters.json` lands) — ADR-0023.
 */
export async function bootstrapClusters(
  cwd: string,
  wikiDir: string,
  opts: PartitionOptions & { alias?: Record<string, string>; now?: Date } = {},
): Promise<ClusterArtifact> {
  const { areas, fileCount } = await buildCodeGraphAreas(cwd, opts);
  const artifact = toArtifact(areas, fileCount, opts.now ?? new Date());
  await writeClustersArtifact(wikiDir, artifact);
  return artifact;
}
