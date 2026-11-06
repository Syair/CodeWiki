import { isAbsolute } from "node:path";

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

// Path identity (CASE_INSENSITIVE_FS, pathIdentity, samePath, containsPath)
// is dependency-free ESM beside the bins, which compare paths before any
// bundle loads; this module is its home for the library.
export {
  CASE_INSENSITIVE_FS,
  containsPath,
  pathIdentity,
  samePath,
} from "../../../bin/path-identity.mjs";
export type { PathCaseOptions } from "../../../bin/path-identity.mjs";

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
