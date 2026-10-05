/**
 * Whether cited source is committed and clean at HEAD: the one reading behind
 * page refresh's clean-source refusal (ADR-0039) and Publication's rule that
 * an Unattended run's cited paths must be clean against HEAD (ADR-0059).
 *
 * A stamp is a commit, and it vouches for the code the Page describes. Bytes
 * that are dirty against HEAD, or in no commit at all, are code that commit
 * does not hold, so each caller refuses them before it stamps. One reading and
 * one classification, so the two refusals cannot disagree about what "clean"
 * means; each words its own consequence.
 *
 * Server-only: it asks git.
 */

import type { GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";

/**
 * What git vouches for at HEAD: the paths dirty against it (staged adds and
 * deletions included) and the paths it tracks. Null when either listing
 * failed, so cleanliness cannot be established.
 *
 * Both listings are in the cited paths' vocabulary: relative to `cwd`, the
 * source root, which may sit below the repository's top level (a package of
 * a monorepo). `ls-files` prints paths that way; `git diff` prints them
 * against the top level unless asked for `--relative`, and a dirty list in
 * the other vocabulary would match no cited path, so an edited file would
 * read as clean.
 */
export type SourceCleanliness = {
  dirty: ReadonlySet<string>;
  tracked: ReadonlySet<string>;
} | null;

export async function readSourceCleanliness(git: GitPort, cwd: string): Promise<SourceCleanliness> {
  const [dirty, tracked] = await Promise.all([git.dirtyFiles(cwd, { relative: true }), git.listFiles(cwd)]);
  if (!dirty || !tracked) return null;
  return {
    dirty: new Set(dirty.map(toPosixPath)),
    tracked: new Set(tracked.map(toPosixPath)),
  };
}

/** `a has`, `a, b have`: a path list as a sentence's subject. */
export function subject(paths: readonly string[], singular: string, plural: string): string {
  return `${paths.join(", ")} ${paths.length === 1 ? singular : plural}`;
}

/**
 * Cited paths that are not committed and clean at HEAD.
 *
 * - `unknown`: git could not list either view, so every path is in doubt.
 * - `unclean`: the dirty paths and the untracked ones, with `why` naming both
 *   as a clause ("a has uncommitted changes, and b is not committed at all").
 */
export type UncleanSource =
  | { kind: "unknown"; paths: string[] }
  | { kind: "unclean"; paths: string[]; why: string };

/**
 * Classify `paths` against a {@link readSourceCleanliness} reading; null when
 * every one is clean, or there are none.
 *
 * Clean means tracked and not dirty. `git diff HEAD` never lists an untracked
 * or ignored file, yet the drift check resolves hash-carrying References into
 * one (ADR-0028's window), so an edited untracked file would otherwise pass as
 * clean while being in no commit at all. A staged add is tracked but already
 * dirty against HEAD.
 */
export function uncleanSource(
  paths: readonly string[],
  clean: SourceCleanliness,
): UncleanSource | null {
  const cited = [...new Set(paths.map(toPosixPath))].sort();
  if (cited.length === 0) return null;
  if (clean === null) return { kind: "unknown", paths: cited };
  const dirty = cited.filter((path) => clean.dirty.has(path));
  const untracked = cited.filter((path) => !clean.tracked.has(path) && !clean.dirty.has(path));
  if (dirty.length === 0 && untracked.length === 0) return null;
  const why = [
    ...(dirty.length > 0 ? [`${subject(dirty, "has", "have")} uncommitted changes`] : []),
    ...(untracked.length > 0 ? [`${subject(untracked, "is", "are")} not committed at all`] : []),
  ].join(", and ");
  return { kind: "unclean", paths: [...dirty, ...untracked].sort(), why };
}
