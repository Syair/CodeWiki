import { isAbsolute, resolve, sep } from "node:path";

/**
 * Separator spelling, in one place.
 *
 * Reference paths are persisted in Page frontmatter, keyed into the Routing
 * map, and compared against Git's changed-file set — all in posix spelling. A
 * Windows working tree hands the same path back with `\`, so every seam that
 * joins one of those sets to a filesystem-derived path has to fold the
 * separator first. Four modules had grown their own private `posix()` for it
 * (drift check/sweep/repair and the GitPort); this is that function, once.
 *
 * Deliberately lexical and total: it never touches the filesystem, never
 * rejects, and never normalizes `.`/`..` — {@link normalizeRepositoryPath} in
 * `repository-path.ts` owns those decisions at the authoring boundary.
 */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Windows and default macOS (APFS/HFS+) volumes treat `Wiki` and `wiki` as one
 * directory; most Linux filesystems do not. Keyed off the OS rather than
 * probed: the paths compared are git's and CodeWiki's spellings of one tree,
 * or a registry path not yet created, never opened. The one copy of this
 * rule: the registry's wiki-dir collisions (ADR-0023), the WikiTarget env
 * binding, the deployment shape and the Revalidation's clean check all read
 * it, so none can fold a path another compares exactly.
 *
 * The fold is conservative: on a case-sensitive volume mounted on macOS it may
 * over-match, but a false collision (a refused redirect) is far safer than a
 * missed one (two wikis silently sharing a directory).
 */
export const CASE_INSENSITIVE_FS =
  process.platform === "win32" || process.platform === "darwin";

export type PathCaseOptions = {
  /**
   * Compare case-insensitively. {@link samePath} and {@link containsPath}
   * default to {@link CASE_INSENSITIVE_FS}: they answer "do these name one
   * directory on this host". A containment gate whose two sides come from one
   * resolver (`resolve` against the root, or `realpath` of both) already
   * shares one spelling and passes `false`, so folding can never widen it on
   * a case-sensitive volume.
   */
  foldCase?: boolean;
};

/**
 * Canonical form of a path for *comparison*, or as a key compared later, never
 * for storage or display. `resolve()` normalizes separators, `.`/`..` and a
 * trailing separator, but not case, so case is folded here.
 */
export function pathIdentity(path: string, options: PathCaseOptions = {}): string {
  const resolved = resolve(path);
  return (options.foldCase ?? CASE_INSENSITIVE_FS) ? resolved.toLowerCase() : resolved;
}

/** Whether two paths name the same directory on this host. */
export function samePath(a: string, b: string, options: PathCaseOptions = {}): boolean {
  return pathIdentity(a, options) === pathIdentity(b, options);
}

/**
 * Whether `root` *is* `path` or contains it. A sibling that merely shares a
 * prefix (`/repo-old` against `/repo`) is not contained, and a filesystem root
 * (`/`, `C:\`), which already ends in a separator, contains everything on it.
 */
export function containsPath(
  root: string,
  path: string,
  options: PathCaseOptions = {},
): boolean {
  const top = pathIdentity(root, options);
  const at = pathIdentity(path, options);
  return at === top || at.startsWith(top.endsWith(sep) ? top : top + sep);
}

/**
 * Repository-relative roots in posix spelling, without a leading `./` or a
 * trailing `/`. A root that could name no directory beneath the top level is
 * dropped: empty, `.`, one that climbs out with `..`, or an absolute path.
 * Dropping, never throwing, keeps every caller on the side that excludes
 * nothing.
 */
export function normalizedRoots(roots: readonly string[]): string[] {
  return roots
    .map((root) => toPosixPath(root).replace(/^\.\/|\/$/g, ""))
    .filter(
      (root) =>
        root.length > 0 &&
        root !== "." &&
        root !== ".." &&
        !root.startsWith("../") &&
        !isAbsolute(root),
    );
}

export type BelowRootOptions = {
  /**
   * Compare case-insensitively. Opt in with {@link CASE_INSENSITIVE_FS} where
   * the two sides can spell one directory in different case: a path git
   * prints from its index against a root read from the filesystem, on a
   * volume that folds case. Off by default, so a caller whose inputs share
   * one spelling keeps its exact comparison.
   */
  foldCase?: boolean;
};

/**
 * Is repository-relative `path` one of `roots` or beneath one? `roots` come
 * from {@link normalizedRoots}. A sibling that merely shares a prefix
 * (`.codewiki-old` against `.codewiki`) is not beneath it.
 */
export function belowRoot(
  path: string,
  roots: readonly string[],
  options: BelowRootOptions = {},
): boolean {
  const fold = options.foldCase ? (value: string) => value.toLowerCase() : (value: string) => value;
  const normalized = fold(toPosixPath(path));
  return roots.some((raw) => {
    const root = fold(raw);
    return normalized === root || normalized.startsWith(`${root}/`);
  });
}
