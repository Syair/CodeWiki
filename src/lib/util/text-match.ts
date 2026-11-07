/**
 * Text matching primitives: the terms a piece of text is matched on, the
 * stop-word lists, set overlap, and one-to-one matching of groups by overlap.
 *
 * Every tokenizer is the same pipeline — fold case, split, drop short words
 * and stop words, optionally stem — and callers differ only in the policy
 * they pass, which is named here so a difference between two matchers is a
 * visible option, never a second copy. Rankings were calibrated on these
 * exact policies (ask-routing thresholds on the EvidencePack, ADR-0069; dedup
 * and find_related thresholds on title overlap), so changing one is a ranking
 * change that needs a bench run.
 *
 * Free of `node:` imports, as `text-fold.ts` is, so client and server match
 * text the same way.
 */

import { foldCase } from "./text-fold";

/** How a text is split into terms and which of them are kept. */
export type TermPolicy = {
  /**
   * What separates terms: `ascii` anything outside `[a-z0-9]` (so a non-ASCII
   * letter is a separator), `word` anything that is not a letter, digit or
   * `_` in any script, `whitespace` whitespace only (punctuation stays inside
   * the term).
   */
  readonly split: "ascii" | "word" | "whitespace";
  /** Terms shorter than this are dropped (default 1: only empty ones). */
  readonly minLength?: number;
  /** Folded terms dropped before stemming. */
  readonly stopwords?: ReadonlySet<string>;
  /** Apply {@link stem} to every kept term. */
  readonly stem?: boolean;
};

const SEPARATORS: Record<TermPolicy["split"], RegExp> = {
  ascii: /[^a-z0-9]+/,
  word: /[^\p{L}\p{N}_]+/u,
  whitespace: /\s+/,
};

/** The text's terms under `policy`, in reading order, repeats kept. */
export function textTerms(text: string, policy: TermPolicy): string[] {
  const minLength = Math.max(1, policy.minLength ?? 1);
  const out: string[] = [];
  for (const word of foldCase(text).split(SEPARATORS[policy.split])) {
    if (word.length < minLength || policy.stopwords?.has(word)) continue;
    out.push(policy.stem ? stem(word) : word);
  }
  return out;
}

/** A deliberately small plural/verb stemmer: enough to join "invocation(s)". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * Words too generic to carry meaning in a Page *title* match — dropping them
 * stops "...flow" / "...module" suffixes from inflating the overlap score.
 */
const TITLE_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "of", "to", "and", "or", "for", "in", "on", "is", "how",
  "what", "with", "by", "page", "flow", "module", "overview", "via",
]);

/**
 * Words that carry no intent in a code *question*. Short on purpose: a term
 * that is merely common is already discounted by its document frequency.
 */
export const QUESTION_STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be by can do does for from has have how if in into is it its of on or " +
    "that the this to was what when where which while who why will with would should could " +
    "there their then than these those they them about any all each does did done not no " +
    "codebase code"
  ).split(" "),
);

/** Title matching (dedup, find_related, capability search): ASCII words of 3+ characters. */
export const TITLE_TERMS: TermPolicy = { split: "ascii", minLength: 3, stopwords: TITLE_STOPWORDS };

type Members = ReadonlySet<string> | readonly string[];

function asSet(members: Members): ReadonlySet<string> {
  return members instanceof Set ? members : new Set(members);
}

/** Number of distinct members shared by two sets. */
export function intersectionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared;
}

/** Jaccard overlap of two sets, |A ∩ B| / |A ∪ B| over distinct members; 0 when both are empty. */
export function jaccard(a: Members, b: Members): number {
  const left = asSet(a);
  const right = asSet(b);
  const shared = intersectionSize(left, right);
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** Overlap coefficient: |A ∩ B| / min(|A|, |B|). Favors "concept ⊆ title". */
export function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  return intersectionSize(a, b) / Math.min(a.size, b.size);
}

/** A group that already exists, with the members it holds. */
type ExistingGroup = { readonly id: string; readonly members: Members };

/**
 * Match proposed groups to existing ones by membership overlap (Jaccard),
 * greedily best-first, each existing group claimed at most once — how a
 * re-derived grouping keeps the ids of the groups that persist (Category
 * rebalance, ADR-0032; Area recluster, ADR-0030). A proposed group that
 * overlaps none is new (`null`); an existing group nothing claims is
 * `unclaimed`. Deterministic: equal scores break on `tieBreak`, then on the
 * existing group's id, then on the proposed group's index.
 *
 * `tieBreak: "shared"` first prefers the pair sharing more members (Areas:
 * a larger community keeps the id when two overlap an Area equally).
 */
export function matchByOverlap(
  existing: readonly ExistingGroup[],
  proposed: readonly Members[],
  options: { tieBreak?: "id" | "shared" } = {},
): { matches: (number | null)[]; unclaimed: number[] } {
  const existingSets = existing.map((group) => asSet(group.members));
  const pairs: { pi: number; ei: number; score: number; shared: number }[] = [];
  proposed.forEach((members, pi) => {
    const proposedSet = asSet(members);
    existingSets.forEach((existingSet, ei) => {
      const shared = intersectionSize(proposedSet, existingSet);
      if (shared > 0) pairs.push({ pi, ei, score: jaccard(proposedSet, existingSet), shared });
    });
  });
  const byShared = options.tieBreak === "shared";
  pairs.sort(
    (x, y) =>
      y.score - x.score ||
      (byShared ? y.shared - x.shared : 0) ||
      existing[x.ei].id.localeCompare(existing[y.ei].id) ||
      x.pi - y.pi,
  );

  const matches: (number | null)[] = proposed.map(() => null);
  const claimed = new Set<number>();
  for (const { pi, ei } of pairs) {
    if (matches[pi] !== null || claimed.has(ei)) continue;
    matches[pi] = ei;
    claimed.add(ei);
  }
  const unclaimed = existing.flatMap((_, ei) => (claimed.has(ei) ? [] : [ei]));
  return { matches, unclaimed };
}
