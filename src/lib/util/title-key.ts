/**
 * Title normalization for identity keys, in one place with its policies named.
 *
 * Four hand-written variants had accumulated across Planning, and the
 * differences between them are *not* interchangeable — two of them feed keys
 * that outlive the process:
 *
 *   - {@link normalizeTitleKey} keys a Planning decision in the machine-local
 *     registry and a Proposal queue backlog id under `.cache`. Its exact
 *     output is a data format: change it and every recorded decision stops
 *     matching its proposal, and every backlog entry is re-minted as new work.
 *     It folds away *all* punctuation, so "Login flow (v2)" and "Login flow
 *     v2" are one concept — the right call for "has the user already judged
 *     this idea?".
 *   - {@link exactTitleIdentity} is merge's *exact* title identity: case and
 *     whitespace only, deliberately not fuzzy (see `merge-plan.ts` — two
 *     titles differing by punctuation are an ambiguity for the semantic pass
 *     to judge, never a silent merge).
 *   - {@link foldTitleCase} is the minimal fold used inside a hashed
 *     candidate id, where the surrounding payload already carries the slice,
 *     type, gaps and references that make the id specific.
 *
 * All three are ASCII-folding by construction: `toLowerCase()` is locale
 * independent here on purpose, so the same title yields the same key on every
 * machine sharing a wiki.
 */

/**
 * Persisted concept key: lowercase, every run of non-alphanumerics collapsed
 * to a single space, trimmed. Non-ASCII letters fold away entirely — a
 * property the stored keys already depend on, so it is pinned by test rather
 * than "fixed".
 */
export function normalizeTitleKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Exact-title identity: case, surrounding and repeated whitespace ignored. */
export function exactTitleIdentity(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Minimal fold for a title embedded in a larger hashed identity payload. */
export function foldTitleCase(title: string): string {
  return title.trim().toLowerCase();
}

/**
 * The typed identity a page proposal is deduplicated by: page type plus
 * {@link exactTitleIdentity}. `merge-plan` recovers the title half by slicing
 * past the separator, so the shape is load-bearing, not cosmetic.
 */
export function typedTitleKey(type: string, title: string): string {
  return `${type}::${exactTitleIdentity(title)}`;
}
