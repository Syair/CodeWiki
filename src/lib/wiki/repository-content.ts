/**
 * Cheap identity for the repository contents visible to CodeWiki.
 *
 * Two identities live here, with deliberately different scopes:
 *
 *   - {@link repositoryContentKey} — *whole-repo* identity. HEAD identifies
 *     every clean tracked file; dirty and untracked files add content digests
 *     so an edit beneath an unchanged commit moves the key. Outline-run
 *     staleness checks depend on exactly this breadth: any commit anywhere
 *     must move it.
 *   - {@link importGraphContentIdentity} — identity of the import-graph's
 *     *build inputs only*, so wiki-only and docs-only commits (which rotate
 *     HEAD but touch no graph node) stop invalidating the graph cache.
 *
 * When Git cannot provide an honest identity, callers must bypass their cache.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import {
  isGraphNodePath,
  IMPORT_GRAPH_POLICY_VERSION,
} from "@/lib/wiki/code-graph/imports";

type RepositoryContentKeyOptions = {
  /** Repo-relative output roots that are derived from source and must not invalidate it. */
  excludeRoots?: readonly string[];
};

function normalizedRoots(roots: readonly string[]): string[] {
  return roots
    .map((root) => root.replace(/\\/g, "/").replace(/^\.\/|\/$/g, ""))
    .filter(
      (root) =>
        root.length > 0 &&
        root !== "." &&
        root !== ".." &&
        !root.startsWith("../") &&
        !isAbsolute(root),
    );
}

function belowRoot(path: string, roots: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, "/");
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

/** Digest of the working-tree bytes, or null when the file can't be read. */
async function workingTreeDigest(cwd: string, path: string): Promise<string | null> {
  try {
    const source = await readFile(join(cwd, path));
    return createHash("sha256").update(source).digest("hex");
  } catch {
    return null;
  }
}

export async function repositoryContentKey(
  cwd: string,
  git: GitPort = systemGit,
  options: RepositoryContentKeyOptions = {},
): Promise<string | null> {
  // The four git views have no data dependency; only the null checks are
  // ordered, and they read identically either way.
  const [head, dirty, tracked, visible] = await Promise.all([
    git.headSha(cwd),
    git.dirtyFiles(cwd),
    git.listFiles(cwd),
    git.listFiles(cwd, { untracked: true }),
  ]);
  if (head === null) return null;
  if (dirty === null) return null;
  if (tracked === null || visible === null) return null;
  const excluded = normalizedRoots(options.excludeRoots ?? []);
  const trackedSet = new Set(tracked);
  const changed = new Set([
    ...dirty,
    ...visible.filter((path) => !trackedSet.has(path)),
  ].filter((path) => !belowRoot(path, excluded)));
  const stamps = await Promise.all(
    [...changed].sort().map(async (path) =>
      `${path}:${(await workingTreeDigest(cwd, path)) ?? "gone"}`,
    ),
  );
  return [cwd, head, ...stamps].join("\0");
}

export type ImportGraphIdentityOptions = {
  /**
   * Stable fold of the effective tsconfig/jsconfig module resolution the graph
   * will be built with (`moduleResolutionKey`). Part of the identity because
   * an alias or `baseUrl` change rewires the graph with every source byte
   * unchanged — {@link IMPORT_GRAPH_POLICY_VERSION} versions *our* extraction
   * policy, so it cannot speak for the target's configuration (COD-197).
   */
  resolutionKey?: string;
};

export type ImportGraphContentIdentity = {
  /** Cache key over exactly the graph's build inputs, plus the policy version. */
  key: string;
  /**
   * The build's file walk, in `ls-files` order and taken from the same
   * snapshot as the key so the two can't disagree. Tracked paths whose
   * working-tree bytes are gone are excluded: git still indexes a file
   * deleted without staging, but it is not something the graph can have a
   * node for (see {@link importGraphContentIdentity}).
   */
  tracked: string[];
  /**
   * Node-eligible path → content identity: `blob:<sha>` where git vouches the
   * working tree matches the index, `sha256:<hex>` where it doesn't (dirty,
   * conflicted, untracked), `gone` where the file can't be read.
   */
  identities: Map<string, string>;
};

/**
 * Identity of the import-graph's *build inputs* — deliberately narrower than
 * {@link repositoryContentKey}. The graph is a pure function of the
 * node-eligible file set and those files' contents (ADR-0022: nodes are
 * language-bearing, exclude-filtered source files), yet the cache used to key
 * on whole-repo identity, so every wiki-only or docs-only commit re-parsed the
 * entire tree — the dogfooding loop (regenerate → commit `.codewiki/`)
 * invalidated the graph on every cycle without touching a node.
 *
 * Inputs covered, and nothing else:
 *   - the node-eligible file list — an add, delete, or rename moves it;
 *   - each node file's content — vouched blob sha for clean files (one
 *     `ls-files` call, no file reads), working-tree digest for dirty or
 *     untracked ones;
 *   - {@link IMPORT_GRAPH_POLICY_VERSION}, because the exclude/alias policy
 *     changes the graph for identical bytes;
 *   - `options.resolutionKey`, for the same reason on the target's side: its
 *     tsconfig/jsconfig `paths` and `baseUrl` decide what a specifier hits.
 *
 * Untracked node-eligible files are keyed even though today's build walks only
 * tracked files: over-invalidating on their appearance is safe, serving a
 * cached graph past a future walk change would not be. Null when git can't
 * answer — callers bypass caching, as with {@link repositoryContentKey}.
 */
export async function importGraphContentIdentity(
  cwd: string,
  git: GitPort = systemGit,
  options: ImportGraphIdentityOptions = {},
): Promise<ImportGraphContentIdentity | null> {
  const [shas, visible] = await Promise.all([
    git.listFilesWithShas(cwd),
    git.listFiles(cwd, { untracked: true }),
  ]);
  if (shas === null || visible === null) return null;

  const identities = new Map<string, string>();
  const digestPaths: string[] = [];
  const tracked: string[] = [];
  for (const [path, sha] of shas) {
    tracked.push(path);
    if (!isGraphNodePath(path)) continue;
    if (sha === null) digestPaths.push(path);
    else identities.set(path, `blob:${sha}`);
  }
  for (const path of visible) {
    if (!shas.has(path) && isGraphNodePath(path)) digestPaths.push(path);
  }
  await Promise.all(
    [...new Set(digestPaths)].map(async (path) => {
      const digest = await workingTreeDigest(cwd, path);
      identities.set(path, digest === null ? "gone" : `sha256:${digest}`);
    }),
  );

  // Path-sorted fold: `identities` insertion order depends on digest timing,
  // the key must not.
  const hash = createHash("sha256");
  hash.update(IMPORT_GRAPH_POLICY_VERSION);
  hash.update(`\0resolution\0${options.resolutionKey ?? ""}`);
  for (const path of [...identities.keys()].sort()) {
    hash.update(`\0${path}\0${identities.get(path)}`);
  }
  return {
    // cwd keeps the process LRU per-target; identical content in two targets
    // would share a graph safely, but eviction accounting stays honest.
    key: [cwd, "import-graph", hash.digest("hex")].join("\0"),
    // A path git still indexes but whose bytes are gone — deleted from the
    // working tree without staging — stays in `identities` so the key moves,
    // and leaves the walk so the build neither lists it as a node nor lets a
    // stale import resolve to it. Deletion is taken from git's index-vs-
    // worktree answer rather than from a read failure during the build, so a
    // transient lock on a file that still exists never restructures the graph.
    tracked: tracked.filter((path) => identities.get(path) !== "gone"),
    identities,
  };
}
