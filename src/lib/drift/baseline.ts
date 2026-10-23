/**
 * The git baseline a Drift check measures a Page against (ADR-0002/0028).
 *
 * Git is an optimization and a fallback, never the source of truth: a captured
 * hash always decides its own Reference, and git only spares us the work of
 * resolving a Reference that has no hash to compare. `git diff` cannot see
 * untracked files, so the changed set is unioned with them before any hashless
 * Reference is judged by it — the ADR-0028 window, where the agent documents
 * code before committing it.
 *
 * A stored sha reaches git only once **Evidence placement** has found it in
 * this clone (ADR-0059): {@link gitBaselineFor} hands git the full sha git
 * itself printed, never the Page's value. An abbreviation would be resolved
 * against every object in the store, reachable or not, and a value the clone
 * lacks would be fetched lazily by a partial clone.
 */

import type { GitAnswer, GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import type { CloneFacts } from "@/lib/wiki/citations/evidence-placement";
import { freshnessAnchor } from "@/lib/wiki/freshness/lag";
import { placedSha, type Placement } from "@/lib/wiki/citations/placement-summary";
import type { Frontmatter, Reference } from "@/lib/wiki/page/schema";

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

/** Which stored commit a Reference's evidence value is. */
export type EvidenceValue = {
  /**
   * `evidence`: the Page anchor, every Reference's Evidence commit until P8
   * records one per Reference. `location`: the Reference's own `located_at`.
   */
  kind: "evidence" | "location";
  /** The value exactly as the Page stores it. */
  value: string;
};

/**
 * The Page-level stamps an evidence value is read from: {@link freshnessAnchor}'s
 * input, which admits a missing `generated_at_sha`, so Monotone capture can
 * read what a Page on disk holds from frontmatter the schema would reject.
 */
type EvidenceFrontmatter = Parameters<typeof freshnessAnchor>[0];

/**
 * The stored commits one Reference's comparison depends on, in the order a
 * Checkout-behind reason names them: the Evidence commit, then the Location
 * commit. A Location commit is placement-only (ADR-0059): it never feeds Lag
 * or the git baseline. P8 swaps the Page anchor for `ref.at`.
 */
export function referenceEvidenceValues(
  frontmatter: EvidenceFrontmatter,
  ref: Pick<Reference, "located_at">,
): EvidenceValue[] {
  const values: EvidenceValue[] = [];
  const anchor = freshnessAnchor(frontmatter);
  if (anchor) values.push({ kind: "evidence", value: anchor });
  if (ref.located_at) values.push({ kind: "location", value: ref.located_at });
  return values;
}

/**
 * Every distinct evidence value a Page stores: its Page anchor and each
 * Reference's Location commit, first-seen order. What its placement summary,
 * and so its Checkout remedy, is computed over.
 */
export function pageEvidenceValues(
  frontmatter: EvidenceFrontmatter & { references: readonly Pick<Reference, "located_at">[] },
): string[] {
  const values = new Set<string>();
  const anchor = freshnessAnchor(frontmatter);
  if (anchor) values.add(anchor);
  for (const ref of frontmatter.references) {
    if (ref.located_at) values.add(ref.located_at);
  }
  return [...values];
}

/**
 * The sha git may diff this Page's hashless References against: the full sha
 * placement found for {@link driftBaselineSha}, or null when git must not be
 * asked. Only a baseline placed in this clone (on a line, newer, or off-line)
 * qualifies, and only where the clone reads historical trees without a lazy
 * fetch. With no Trunk basis a reachable baseline is off-line, so a
 * trunk-less clone still diffs exactly as before placement existed.
 */
export function gitBaselineFor(
  frontmatter: Pick<
    Frontmatter,
    "generated_at_sha" | "verified_at_sha" | "verified_source_clean"
  >,
  placed: ReadonlyMap<string, Placement>,
  history: CloneFacts["history"],
): string | null {
  if (!history.trees) return null;
  const placement = placed.get(driftBaselineSha(frontmatter));
  return placement ? placedSha(placement) : null;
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
export type ChangedCache = Map<string, Set<string> | null | typeof DIFF_TIMED_OUT>;

/**
 * A baseline diff that ran out of time (design P7), cached like any other
 * answer so a sweep asks once. It is no evidence, exactly as a null is, but
 * Drift words it as a timeout rather than as a missing baseline, since raising
 * the history timeout is what fixes it.
 */
export const DIFF_TIMED_OUT = "git-timed-out";

/** A listing slot's entry: only diffs are ever cached as timed out. */
function listingEntry(entry: Set<string> | null | typeof DIFF_TIMED_OUT | undefined): Set<string> | null {
  return entry instanceof Set ? entry : null;
}

/** {@link GitPort.changedFilesSince}'s answer as a cache entry. */
export function changedEntry(answer: GitAnswer<Set<string>>): Set<string> | null | typeof DIFF_TIMED_OUT {
  if (answer.ok) return answer.value;
  return answer.cause === "git-timed-out" ? DIFF_TIMED_OUT : null;
}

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
  /** `changed` is null because the diff ran out of time, not for want of a baseline. */
  timedOut?: boolean;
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
 *
 * `sha` is {@link gitBaselineFor}'s answer. Null means git must not be asked,
 * and reads exactly as a baseline git could not diff: no evidence either way.
 */
export async function baselineChangedSet(
  git: GitPort,
  cwd: string,
  sha: string | null,
  needsUntracked: boolean,
  changedCache?: ChangedCache,
): Promise<BaselineResult> {
  if (sha === null) return { changed: null, known: null };
  let entry: Set<string> | null | typeof DIFF_TIMED_OUT;
  if (changedCache?.has(sha)) {
    entry = changedCache.get(sha)!;
  } else {
    entry = changedEntry(await git.changedFilesSince(cwd, sha));
    changedCache?.set(sha, entry);
  }
  if (entry === DIFF_TIMED_OUT) return { changed: null, known: null, timedOut: true };
  const changed = entry;
  if (!needsUntracked || changed === null) {
    return { changed, known: null };
  }

  let untracked: Set<string> | null;
  let known: Set<string> | null;
  if (changedCache?.has(UNTRACKED_KEY) && changedCache.has(KNOWN_KEY)) {
    untracked = listingEntry(changedCache.get(UNTRACKED_KEY));
    known = listingEntry(changedCache.get(KNOWN_KEY));
  } else {
    const listings = await gitFileListings(git, cwd);
    untracked = listings?.untracked ?? null;
    known = listings?.known ?? null;
    changedCache?.set(UNTRACKED_KEY, untracked);
    changedCache?.set(KNOWN_KEY, known);
  }
  return { changed: unionWithUntracked(changed, untracked), known };
}
