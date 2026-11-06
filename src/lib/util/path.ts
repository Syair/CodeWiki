import { isAbsolute } from "node:path";

/**
 * Separator spelling, in one place.
 *
 * Reference paths are persisted in Page frontmatter, keyed into the Routing
 * map, and compared against Git's changed-file set — all in posix spelling. A
 * Windows working tree hands the same path back with `\`, so every seam that
 * joins one of those sets to a filesystem-derived path has to fold the
 * separator first.
 *
 * Deliberately lexical and total: it never touches the filesystem, never
 * rejects, and never normalizes `.`/`..` — {@link normalizeRepositoryPath} in
 * `repository-path.ts` owns those decisions at the authoring boundary.
 */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Lowercased extension of a path's file name, including the dot; "" when it
 * has none. A dotfile (`.ts`) has none, and a dot in a directory name is not
 * the file's: the one rule the extension table (`code/extensions`) and the
 * containment gate that admits by it (`repository-path`) both read, so the
 * gate cannot open a file the table rejects.
 */
export function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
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

type BelowRootOptions = {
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
