/**
 * Cheap identity for the repository contents visible to CodeWiki.
 *
 * HEAD identifies every clean tracked file. Dirty and untracked files add
 * content digests so an edit beneath an unchanged commit moves the key without
 * forcing callers to read and hash the entire repository. When Git cannot
 * provide an honest identity, callers must bypass their cache.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";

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

export async function repositoryContentKey(
  cwd: string,
  git: GitPort = systemGit,
  options: RepositoryContentKeyOptions = {},
): Promise<string | null> {
  const head = await git.headSha(cwd);
  if (head === null) return null;
  const dirty = await git.dirtyFiles(cwd);
  if (dirty === null) return null;
  const tracked = await git.listFiles(cwd);
  const visible = await git.listFiles(cwd, { untracked: true });
  if (tracked === null || visible === null) return null;
  const excluded = normalizedRoots(options.excludeRoots ?? []);
  const trackedSet = new Set(tracked);
  const changed = new Set([
    ...dirty,
    ...visible.filter((path) => !trackedSet.has(path)),
  ].filter((path) => !belowRoot(path, excluded)));
  const stamps = await Promise.all(
    [...changed].sort().map(async (path) => {
      try {
        const source = await readFile(join(cwd, path));
        return `${path}:${createHash("sha256").update(source).digest("hex")}`;
      } catch {
        return `${path}:gone`;
      }
    }),
  );
  return [cwd, head, ...stamps].join("\0");
}
