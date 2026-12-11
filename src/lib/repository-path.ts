/**
 * Canonical repository-relative paths at the authoring boundary.
 *
 * A Reference path is persisted, indexed, and later compared with Git's
 * changed-file set, so spelling is data rather than presentation. This seam
 * accepts `/` and `\\` separators, removes redundant `.` segments, rejects
 * absolute paths and every `..` segment, then resolves case variants against
 * the repository's own file spelling. A case-insensitive key with more than
 * one repository spelling is ambiguous and is rejected rather than guessed.
 *
 * Git's visible listing includes tracked and untracked-but-not-ignored files.
 * Those untracked files remain valid citation targets: Direct authoring has
 * always resolved the working tree, not only committed files. If a file is
 * ignored (or Git is unavailable), the working tree's directory entries supply
 * its canonical spelling; case collisions are rejected. Missing relative paths
 * are normalized and passed through. Authoring checks cited files on disk
 * after canonicalization, independently of best-effort hash capture.
 */

import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { containsPath, extensionOf, toPosixPath } from "@/lib/util/path";

/** A lexical path after repository-relative normalization. */
export function normalizeRepositoryPath(path: string): string | null {
  if (path.includes("\0")) return null;
  const slashed = toPosixPath(path).trim();
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}

type RepositoryPathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export type RepositoryPathResolver = (
  path: string,
) => Promise<RepositoryPathResult>;

function folded(path: string): string {
  return path.toLocaleLowerCase("en-US");
}

type FilesystemSpelling =
  | { kind: "found"; path: string }
  | { kind: "unavailable" }
  | { kind: "ambiguous"; error: string }
  | { kind: "error"; error: string };

async function sameFilesystemTarget(
  cwd: string,
  left: string,
  right: string,
): Promise<boolean> {
  try {
    const [leftReal, rightReal] = await Promise.all([
      realpath(resolve(cwd, left)),
      realpath(resolve(cwd, right)),
    ]);
    return leftReal === rightReal;
  } catch {
    return false;
  }
}

/**
 * Recover the spelling of an existing path when Git cannot see it (for
 * example, a gitignored file or a Git-less working tree). Directory entries
 * are compared case-insensitively at each segment instead of trusting the
 * host's lookup behavior: this works on both case-sensitive and
 * case-insensitive filesystems and lets us reject a real case collision.
 * A scan key prefers an exact entry and checks containment at each step.
 */
async function filesystemSpelling(
  cwd: string,
  path: string,
  rawPath: string,
  realRoot?: string,
): Promise<FilesystemSpelling> {
  let current = realRoot ?? resolve(cwd);
  const canonicalSegments: string[] = [];

  try {
    for (const segment of path.split("/")) {
      const names = await readdir(current);
      const matches = realRoot !== undefined && names.includes(segment)
        ? [segment]
        : names.filter((name) => folded(name) === folded(segment));
      if (matches.length === 0) return { kind: "unavailable" };
      if (matches.length > 1) {
        const variants = matches.map((name) => [...canonicalSegments, name].join("/")).sort();
        return {
          kind: "ambiguous",
          error: `Path "${rawPath}" is ambiguous — filesystem case-insensitive matches: ${variants.join(", ")}.`,
        };
      }

      canonicalSegments.push(matches[0]);
      current = join(current, matches[0]);
      if (realRoot !== undefined) {
        // Check each directory before the next readdir can enumerate it through a link.
        current = await realpath(current);
        if (!containsPath(realRoot, current, { foldCase: false })) {
          return { kind: "error", error: `Path "${rawPath}" is unsafe.` };
        }
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "unavailable" };
    return {
      kind: "error",
      error: `Cannot determine the canonical spelling of path "${rawPath}" (${code ?? "filesystem error"}).`,
    };
  }

  return { kind: "found", path: realRoot === undefined ? canonicalSegments.join("/") : toPosixPath(relative(realRoot, current)) };
}

/** Resolve a citation to an exact on-disk scan key. A nonexact alias must have one spelling. */
export async function resolveRepositorySourcePath(cwd: string, rawPath: string): Promise<RepositoryPathResult> {
  const path = normalizeRepositoryPath(rawPath);
  if (!path) return { ok: false, error: `Path "${rawPath}" is unsafe.` };
  const realRoot = await realpath(cwd).catch(() => null);
  if (realRoot === null) return { ok: false, error: `Cannot resolve the source root for path "${rawPath}".` };
  const fs = await filesystemSpelling(cwd, path, rawPath, realRoot);
  if (fs.kind === "ambiguous" || fs.kind === "error") return { ok: false, error: fs.error };
  if (fs.kind === "unavailable") return { ok: false, error: `${rawPath}: file does not exist.` };
  return { ok: true, path: fs.path };
}

/** Build one memoized resolver so a page with many citations lists Git once. */
export async function createRepositoryPathResolver(
  cwd: string,
  git: GitPort = systemGit,
): Promise<RepositoryPathResolver> {
  const [tracked, visible] = await Promise.all([
    git.listFiles(cwd),
    git.listFiles(cwd, { untracked: true }),
  ]);

  const byFolded = new Map<string, Set<string>>();
  // A listing git could not give leaves the filesystem's spelling to decide.
  for (const raw of [...(tracked.ok ? tracked.value : []), ...(visible.ok ? visible.value : [])]) {
    const path = normalizeRepositoryPath(raw);
    if (!path) continue;
    const key = folded(path);
    const variants = byFolded.get(key) ?? new Set<string>();
    variants.add(path);
    byFolded.set(key, variants);
  }

  const filesystemCache = new Map<string, FilesystemSpelling>();

  return async (rawPath: string): Promise<RepositoryPathResult> => {
    const path = normalizeRepositoryPath(rawPath);
    if (!path) {
      return {
        ok: false,
        error:
          `Path "${rawPath}" is unsafe — use a repository-relative path without absolute or traversal segments.`,
      };
    }

    let fs = filesystemCache.get(path);
    if (!fs) {
      fs = await filesystemSpelling(cwd, path, rawPath);
      filesystemCache.set(path, fs);
    }
    if (fs.kind === "ambiguous" || fs.kind === "error") {
      return { ok: false, error: fs.error };
    }

    const variants = byFolded.get(folded(path));
    if (variants && variants.size > 1) {
      return {
        ok: false,
        error:
          `Path "${rawPath}" is ambiguous — case-insensitive repository matches: ${[...variants].sort().join(", ")}.`,
      };
    }
    if (variants?.size === 1) {
      const trackedPath = [...variants][0];
      // A Git-visible spelling and an existing filesystem spelling that
      // disagree under the case-folded key indicate two distinct files on a
      // case-sensitive host (one tracked, one ignored). Persisting either
      // spelling would make reads and routing disagree, so reject the alias.
      if (
        fs.kind === "found" &&
        fs.path !== trackedPath &&
        !(await sameFilesystemTarget(cwd, fs.path, trackedPath))
      ) {
        return {
          ok: false,
          error:
            `Path "${rawPath}" is ambiguous — Git resolves to "${trackedPath}" ` +
            `but the working tree contains "${fs.path}".`,
        };
      }
      return { ok: true, path: trackedPath };
    }

    if (fs.kind === "found") return { ok: true, path: fs.path };

    // A visible listing is unavailable for ignored files, missing generated
    // references, and Git-less test/working trees. Preserve the existing read
    // contract by retaining the normalized spelling; strict Direct validation
    // or best-effort generation performs the actual file read afterward.
    return { ok: true, path };
  };
}

/* ------------------------------------------------------------------------ */
/* Containment                                                               */
/* ------------------------------------------------------------------------ */

/**
 * Which lexical rule a caller applies before any I/O.
 *
 * - `repository` runs the full authoring-boundary normalization
 *   ({@link normalizeRepositoryPath}): separators folded, `.` segments
 *   removed, and every absolute or `..`-bearing path rejected outright. Drift
 *   capture and check read frontmatter paths this way.
 * - `relative` rejects only absolute paths and NUL, then lets `resolve()`
 *   collapse the rest — so an interior `..` that stays inside the root is
 *   admitted. The Source window seam has always accepted those, and the
 *   containment check below is what makes that safe.
 */
type ContainedLexicalPolicy = "repository" | "relative";

type ContainedPathOptions = {
  lexical: ContainedLexicalPolicy;
  /** When present, an extension outside the set fails before any I/O. */
  allowedExtensions?: ReadonlySet<string>;
  /** Precomputed real path of `root`, hoisted by high-volume scanners. */
  realRoot?: string;
};

type ContainedPathResult =
  | { ok: true; path: string; canonicalPath: string; real: string; ext: string }
  /** Failed the lexical rule before any path resolution or I/O. */
  | { ok: false; reason: "not-relative" }
  /** Resolved (or canonicalized) to somewhere outside the root. */
  | { ok: false; reason: "escapes-root" }
  | { ok: false; reason: "extension-not-allowed"; ext: string }
  | { ok: false; reason: "io-error"; error: NodeJS.ErrnoException };

/**
 * The containment gate three seams had each written out: a lexical rule, then
 * a resolved-path prefix check, then a realpath check on *both* sides.
 *
 * All three parts are load-bearing. `resolve()` does not follow links, so the
 * lexical check alone would let a symlink or a Windows junction inside the
 * scanned codebase read its target outside it; and the root must be
 * canonicalized too, because a `cwd` that is itself reached through a link
 * would otherwise never match its own children. The canonical path is
 * returned so the caller opens *that* — leaving no link for a post-check swap
 * to redirect (the check-to-use gap).
 *
 * I/O failures are returned rather than mapped: each caller has its own domain
 * vocabulary for a missing, unreadable, or non-directory path, and one of them
 * deliberately rethrows what it does not recognize.
 */
export async function resolveContainedPath(
  cwd: string,
  relPath: string,
  opts: ContainedPathOptions,
): Promise<ContainedPathResult> {
  let lexical: string;
  if (opts.lexical === "repository") {
    const normalized = normalizeRepositoryPath(relPath);
    if (!normalized) return { ok: false, reason: "not-relative" };
    lexical = normalized;
  } else {
    if (isAbsolute(relPath) || relPath.includes("\0")) {
      return { ok: false, reason: "not-relative" };
    }
    lexical = normalize(relPath);
  }

  const ext = extensionOf(relPath);
  if (opts.allowedExtensions && !opts.allowedExtensions.has(ext)) {
    return { ok: false, reason: "extension-not-allowed", ext };
  }

  // `cwd` may arrive un-normalized (e.g. CODEWIKI_TARGET set with forward
  // slashes on Windows), while `resolve()` always emits the OS-native
  // separator — comparing against the raw `cwd` would then never match.
  const root = resolve(cwd);
  const abs = resolve(root, lexical);
  // Both sides of each gate come from one resolver, so they share a spelling
  // and are compared exactly: folding could only widen the gate.
  if (!containsPath(root, abs, { foldCase: false })) {
    return { ok: false, reason: "escapes-root" };
  }

  try {
    const [realRoot, real] = await Promise.all([
      opts.realRoot === undefined ? realpath(root) : opts.realRoot,
      realpath(abs),
    ]);
    if (!containsPath(realRoot, real, { foldCase: false })) {
      return { ok: false, reason: "escapes-root" };
    }
    return { ok: true, path: lexical, canonicalPath: toPosixPath(relative(realRoot, real)), real, ext };
  } catch (err) {
    return { ok: false, reason: "io-error", error: err as NodeJS.ErrnoException };
  }
}
