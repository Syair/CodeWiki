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
