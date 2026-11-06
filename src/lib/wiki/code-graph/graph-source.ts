/**
 * Canonical import-graph acquisition (COD-197) — the one Module that turns a
 * target repository into `{ nodes, edges }` for every consumer: the Round-1
 * bootstrap (ADR-0022), live Coverage, the Coverage Map, Planning slices, and
 * Refresh Areas.
 *
 * Before this Module the bootstrap loaded tsconfig/jsconfig resolution while
 * live Coverage did not, so a repo whose imports go through `paths` aliases or
 * a bare `baseUrl` was partitioned on edges Coverage could never see: the same
 * repository, two differently-connected graphs, and a Gap list ranked by a
 * degree the Areas disagreed with.
 *
 * What it owns, so no consumer re-derives any of it:
 *   - the tracked File universe (`git ls-files`, `isGraphNodePath`-filtered);
 *   - the effective module resolution — the target's tsconfig/jsconfig config
 *     with caller overrides layered on top;
 *   - graph-scoped content identity, which folds that effective resolution in
 *     alongside node contents, so editing `paths` invalidates the process and
 *     persisted caches with every source byte unchanged;
 *   - the per-file extraction memo, the persisted artifact, the process LRU,
 *     and the double-snapshot check that refuses to *retain* a graph the
 *     pre-build key does not describe.
 *
 * When git cannot vouch for an identity there is no honest key. The build still
 * runs — with the same resolution, never a degraded one — and nothing is
 * cached: that fallback bypasses caching, not configuration.
 */

import { join } from "node:path";
import { LruMap } from "@/lib/util/memo";
import { systemGit, type GitPort } from "@/lib/git";
import {
  buildImportEdges,
  loadModuleResolutionConfig,
  readImportSourceFile,
  type ImportEdge,
  type ModuleResolutionOptions,
} from "./imports";
import {
  readImportGraphArtifact,
  writeImportGraphArtifact,
  type CachedImportGraph,
} from "@/lib/wiki/import-graph-cache";
import { importGraphContentIdentity } from "@/lib/wiki/repository-content";

/** The File universe plus its import edges — the repo-only half of any build. */
export type ImportGraphSnapshot = CachedImportGraph;

export type ImportGraphRequest = {
  /** Source root of the target repository. */
  cwd: string;
  /** Wiki dir holding the persisted artifact; null skips disk caching only. */
  wikiDir?: string | null;
  git?: GitPort;
  /** Caller overrides layered over the target's tsconfig/jsconfig config. */
  resolution?: ModuleResolutionOptions;
  /** Maximum concurrent bounded source read/extraction tasks for a cold graph. */
  concurrency?: number;
  onFileProgress?: (progress: { completed: number; total: number }) => void;
};

/**
 * List the repo's tracked files (relative, POSIX). Prefers `git ls-files` so we
 * inherit `.gitignore`; the import resolver and exclude set filter the rest.
 *
 * Throws when git cannot list them. The target is a git repository, so an
 * unlistable one has an unknown graph, not an empty one: read as empty, every
 * change would sit outside a graph that seemed to have been read, and impact
 * would never take its `graph-unavailable` fallback (ADR-0068).
 */
export async function listTrackedFiles(
  cwd: string,
  git: GitPort = systemGit,
): Promise<string[]> {
  const listed = await git.listFiles(cwd);
  if (!listed.ok) {
    throw new Error(
      listed.cause === "git-timed-out"
        ? `git ran out of time listing the files of ${cwd}, so its import graph is unknown`
        : `git could not list the files of ${cwd}, so its import graph is unknown`,
    );
  }
  return listed.value;
}

/**
 * The resolution every consumer must build with: the target's own
 * tsconfig/jsconfig options, with explicit caller overrides winning. Resolving
 * it in one place is the point of the Module — a consumer that skips it sees a
 * differently-connected repository.
 */
export async function effectiveModuleResolution(
  cwd: string,
  overrides: ModuleResolutionOptions = {},
): Promise<ModuleResolutionOptions> {
  const config = await loadModuleResolutionConfig(cwd);
  const baseUrl = overrides.baseUrl ?? config.baseUrl;
  const paths = overrides.paths ?? config.paths;
  return {
    ...(overrides.alias === undefined ? {} : { alias: overrides.alias }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(paths === undefined ? {} : { paths }),
  };
}

/**
 * Stable fold of an effective resolution, for the cache key. Entries are
 * sorted: merge order decides object key order and the key must not inherit
 * it. Resolution belongs in the key because it changes the graph for identical
 * bytes — the one invalidation `IMPORT_GRAPH_POLICY_VERSION` cannot express,
 * since that versions our policy, not the target's config.
 */
export function moduleResolutionKey(resolution: ModuleResolutionOptions): string {
  const byKey = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  return JSON.stringify({
    alias: Object.entries(resolution.alias ?? {}).sort(byKey),
    baseUrl: resolution.baseUrl ?? null,
    paths: Object.entries(resolution.paths ?? {})
      .map(([pattern, targets]) => [pattern, [...targets]] as const)
      .sort(byKey),
  });
}

/**
 * Two-level, content-keyed cache in the same discipline as `compile-cache.ts`:
 * a small process LRU in front of one machine-local persisted graph per wiki
 * target.
 *
 * The walk reads and tree-sitter-parses every tracked source file, and every
 * Coverage surface re-runs it: the reader route, the Live endpoint's op, the
 * planning-slice builders — and `/api/coverage-map`, which fires on *every*
 * drill-down click.
 *
 * Small and least-recently-used evicted: one live target plus whatever a project
 * switch left behind, never a set that grows with uptime.
 */
const GRAPH_CACHE_MAX = 4;
type ImportGraphProgress = { completed: number; total: number };
type GraphCacheEntry = {
  promise: Promise<ImportGraphSnapshot>;
  observers: Set<(progress: ImportGraphProgress) => void>;
  lastProgress?: ImportGraphProgress;
  settled: boolean;
};

const graphCache = new LruMap<string, GraphCacheEntry>(GRAPH_CACHE_MAX);

/** Test/diagnostic hook. */
export function _clearImportGraphCache(): void {
  graphCache.clear();
}

export async function loadImportGraph(
  request: ImportGraphRequest,
): Promise<ImportGraphSnapshot> {
  const { cwd, wikiDir = null, git = systemGit } = request;
  const resolution = await effectiveModuleResolution(cwd, request.resolution);
  const resolutionKey = moduleResolutionKey(resolution);
  const buildOptions = {
    ...resolution,
    concurrency: request.concurrency,
  };
  const read = (p: string) => readImportSourceFile(join(cwd, p));

  const identity = await importGraphContentIdentity(cwd, git, { resolutionKey });
  if (identity === null) {
    // No honest key, so nothing may be retained — but the build still runs
    // with the target's real resolution. Bypassing the cache must never mean
    // bypassing configuration (COD-197).
    const tracked = await listTrackedFiles(cwd, git);
    const { nodes, edges } = await buildImportEdges(tracked, read, {
      ...buildOptions,
      onFileProgress: request.onFileProgress,
    });
    return { nodes, edges };
  }
  const { key } = identity;

  const hit = graphCache.get(key);
  if (hit) {
    if (!hit.settled && request.onFileProgress) {
      hit.observers.add(request.onFileProgress);
      if (hit.lastProgress) request.onFileProgress(hit.lastProgress);
    }
    return hit.promise;
  }

  // Set false when the post-build snapshot contradicts `key`; the result is
  // still served, but must not be retained under a key it does not describe.
  let describesKey = true;
  const observers = new Set<(progress: ImportGraphProgress) => void>();
  if (request.onFileProgress) observers.add(request.onFileProgress);
  const entry: GraphCacheEntry = {
    promise: Promise.resolve({ nodes: [], edges: [] }),
    observers,
    settled: false,
  };
  const emitProgress = (progress: ImportGraphProgress) => {
    entry.lastProgress = progress;
    for (const observer of entry.observers) observer(progress);
  };
  const pending = (async (): Promise<ImportGraphSnapshot> => {
    const persisted = wikiDir === null ? null : await readImportGraphArtifact(wikiDir);
    if (persisted && persisted.repositoryKey === key) {
      return { nodes: persisted.nodes, edges: persisted.edges };
    }
    // `identity.tracked` is the same snapshot the key hashed — a second
    // `ls-files` here could straddle a concurrent commit.
    const { nodes, edges, extraction } = await buildImportEdges(identity.tracked, read, {
      ...buildOptions,
      onFileProgress: emitProgress,
      identities: identity.identities,
      // A superseded artifact still pays: its per-file memo is verified entry
      // by entry against current identity, so a resolution-only key move
      // re-runs resolution globally without re-parsing a single file.
      memo: persisted?.extraction,
    });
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
    const post = await importGraphContentIdentity(cwd, git, { resolutionKey });
    if (post === null || post.key !== key) {
      describesKey = false;
      return { nodes, edges };
    }
    if (wikiDir !== null) {
      try {
        await writeImportGraphArtifact(wikiDir, {
          repositoryKey: key,
          nodes,
          edges,
          extraction,
        });
      } catch (error) {
        console.error("[code-graph] failed to persist import graph cache:", error);
      }
    }
    return { nodes, edges };
  })();
  entry.promise = pending;
  graphCache.set(key, entry);
  const forget = () => {
    if (graphCache.get(key) === entry) graphCache.delete(key);
  };
  pending.then(
    () => {
      entry.settled = true;
      entry.observers.clear();
      if (!describesKey) forget();
    },
    () => {
      entry.settled = true;
      entry.observers.clear();
      // Never cache a failed walk — a transient read error must be retried.
      forget();
    },
  );

  return pending;
}

export type { ImportEdge };
