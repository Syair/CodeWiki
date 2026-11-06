/**
 * The shape a git object name must have, declared once: before it may reach a
 * git argv (ADR-0059) and wherever a Page, a policy or a refusal stores one.
 * Client-safe, with no imports, so the reader's dialogs and the wire schemas
 * check a sha by the same rule the GitPort does; `git-internal` re-exports it
 * as part of the GitPort's shared vocabulary.
 */

/**
 * A sha as git prints one and a Page or policy stores one: 4 to 64 lowercase
 * hex digits. Four is git's own minimum abbreviation length, and 64 a
 * SHA-256 name. A schema that reads a stored value lowercases first, or
 * refuses a value git would never have printed.
 */
export const STORED_SHA_PATTERN = /^[0-9a-f]{4,64}$/;

/**
 * An abbreviated-or-full git object name in either case — the only shape
 * allowed onto a git argv. Shas arrive from `.codewiki/*.mdx` frontmatter,
 * i.e. from whatever repo the user pointed CodeWiki at, and an argv element
 * beginning with `-` is still an *option* to git no matter that no shell saw
 * it: a `generated_at_sha` of `--output=<path>` makes `git diff` truncate that
 * path. Hex-only admits no option token at all, and nothing shorter than four
 * digits could have resolved anyway.
 */
export function isSha(sha: string): boolean {
  return STORED_SHA_PATTERN.test(sha.toLowerCase());
}

/** A full object name as stored: 40 (SHA-1) or 64 (SHA-256) lowercase hex digits. */
export const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A full object name in either case. The placement primitives take nothing
 * shorter. A stored abbreviation is a value placement has not resolved yet,
 * and git would resolve it against every object in the store, reachable or
 * not; placement resolves it against a first-parent line or the reachable set
 * first and hands git only the full name git printed (ADR-0059: no stored sha
 * reaches argv unplaced).
 */
export function isFullSha(sha: string): boolean {
  return FULL_SHA_PATTERN.test(sha.toLowerCase());
}
