/**
 * The git baseline a Drift check measures a Page against (ADR-0002/0028).
 *
 * Git is an optimization and a fallback, never the source of truth: a captured
 * hash always decides its own Reference, and git only spares us the work of
 * resolving a Reference that has no hash to compare. `git diff` cannot see
 * untracked files, so the changed set is unioned with them before any hashless
 * Reference is judged by it — the ADR-0028 window, where the agent documents
 * code before committing it.
 */

import type { GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import type { Frontmatter } from "@/lib/wiki/schema";

/**
 * The git baseline a page's drift is measured from. Revalidation metadata is
 * separate from generation authorship (ADR-0039): its SHA is safe as the git
 * baseline only when the verified snapshot was committed-clean; otherwise
 * captured hashes remain authoritative and the older generation baseline keeps
 * git from skipping dirty evidence. One encoding, so the sweep's pre-warm
 * cannot key its cache on a different sha than the check looks up.
 */
export function driftBaselineSha(
  frontmatter: Pick<
    Frontmatter,
    "generated_at_sha" | "verified_at_sha" | "verified_source_clean"
  >,
): string {
  return frontmatter.verified_source_clean && frontmatter.verified_at_sha
    ? frontmatter.verified_at_sha
    : frontmatter.generated_at_sha;
}

/**
 * Cache slot for the untracked-file listing. `git diff <sha>` never reports a
 * path git doesn't track, so an unfixed changed-set answers "unchanged" for a
 * file that was written after generation and never committed. A git sha is
 * hex, so this shares {@link ChangedCache} without ever colliding with one.
 */
export const UNTRACKED_KEY = "\0codewiki-untracked";
/** Cache slot for the union of tracked + visible-untracked paths. */
export const KNOWN_KEY = "\0codewiki-known";

/**
 * A sweep's per-baseline memo of `git diff`, plus the two listing slots above.
 * Caller-visible: the sweep pre-warms it so one `git diff` serves every Page on
 * that baseline instead of one per Page.
 */
export type ChangedCache = Map<string, Set<string> | null>;

export type GitFileListings = {
  untracked: Set<string>;
  known: Set<string>;
};

/** List Git's two views once, normalizing the path vocabulary at the seam. */
export async function gitFileListings(
  git: GitPort,
  cwd: string,
): Promise<GitFileListings | null> {
  const [withUntracked, tracked] = await Promise.all([
    git.listFiles(cwd, { untracked: true }),
    git.listFiles(cwd),
  ]);
  if (!withUntracked || !tracked) return null;
  const trackedSet = new Set(tracked.map(toPosixPath));
  const visibleSet = new Set(withUntracked.map(toPosixPath));
  const untracked = new Set(
    [...visibleSet].filter((path) => !trackedSet.has(path)),
  );
  return {
    untracked,
    known: new Set([...trackedSet, ...visibleSet]),
  };
}

export type BaselineResult = {
  changed: Set<string> | null;
  /** null means Git could not establish tracked/visible membership. */
  known: Set<string> | null;
};

/**
 * Memo for the changed∪untracked union, keyed on the *identity* of the raw
 * changed set.
 *
 * The union is a pure function of its two inputs, so two calls holding the same
 * pair of Set objects must produce the same result — which makes object
 * identity a complete key, and makes the provenance bookkeeping the earlier
 * (cache, sha) scheme needed unnecessary: a Set reached from two shas would
 * have yielded the same union anyway, and a WeakMap keyed on the changed set
 * expires with the cache that holds it rather than needing eviction. `known`
 * never entered the union, so it is not part of the key either.
 */
const unionMemo = new WeakMap<
  Set<string>,
  { untracked: Set<string>; union: Set<string> }
>();

function unionWithUntracked(
  changed: Set<string>,
  untracked: Set<string> | null,
): Set<string> {
  if (!untracked || untracked.size === 0) return changed;
  const memo = unionMemo.get(changed);
  if (memo && memo.untracked === untracked) return memo.union;
  const union = new Set([...changed, ...untracked]);
  unionMemo.set(changed, { untracked, union });
  return union;
}

/**
 * The changed-file set for one baseline, unioned with the untracked paths git
 * omits — memoized in `changedCache` so a sweep pays for each at most once.
 * The untracked listing walks the whole worktree, so it is fetched only when
 * the page actually has a Reference git would decide: one carrying no hash.
 */
export async function baselineChangedSet(
  git: GitPort,
  cwd: string,
  sha: string,
  needsUntracked: boolean,
  changedCache?: ChangedCache,
): Promise<BaselineResult> {
  let changed: Set<string> | null;
  if (changedCache?.has(sha)) {
    changed = changedCache.get(sha)!;
  } else {
    changed = await git.changedFilesSince(cwd, sha);
    changedCache?.set(sha, changed);
  }
  if (!needsUntracked || changed === null) {
    return { changed, known: null };
  }

  let untracked: Set<string> | null;
  let known: Set<string> | null;
  if (changedCache?.has(UNTRACKED_KEY) && changedCache.has(KNOWN_KEY)) {
    untracked = changedCache.get(UNTRACKED_KEY)!;
    known = changedCache.get(KNOWN_KEY)!;
  } else {
    const listings = await gitFileListings(git, cwd);
    untracked = listings?.untracked ?? null;
    known = listings?.known ?? null;
    changedCache?.set(UNTRACKED_KEY, untracked);
    changedCache?.set(KNOWN_KEY, known);
  }
  return { changed: unionWithUntracked(changed, untracked), known };
}
