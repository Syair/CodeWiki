/**
 * **Monotone capture** (I6, ADR-0059): no stamping write moves a Page's
 * evidence behind a value the Page already holds.
 *
 * A stamp S is judged against the Page's pre-write evidence values (its
 * Freshness anchor and every Reference's Location commit), each placed
 * against S rather than HEAD. The write is refused when a value is newer than
 * S (pull), when a shallow clone cannot place one (fetch full history), or
 * when one is absent from a wiki repository's code clone, where it may simply
 * be newer than the last fetch. Replacing an off-line value, or an absent one
 * an in-repo clone proves off-trunk, is ADR-0040:19's recovery and allowed; so
 * is a value that could never have been a stamp (malformed, or ambiguous in
 * this clone). A Checkout-behind Page therefore accepts no evidence stamp,
 * which is what makes every stamp clone-independent.
 *
 * The pre-write set is read only from `prior`, the Page's bytes as they stand
 * on disk, read under the wiki lock the writer holds. Never from the candidate
 * a write is about to publish: a Direct-authoring update rebuilds its
 * References without `located_at` and a re-clustered Area rebuilds them from
 * files, so a candidate has already lost exactly the values I6 exists to
 * protect. Taking the bytes rather than a list of values is what keeps a
 * caller from handing in a set derived from such a candidate.
 *
 * This module words every I6 refusal, so every surface prints the same bytes.
 * Server-only: placement spawns git.
 */

import { pageEvidenceValues } from "@/lib/drift/baseline";
import { splitPageRaw } from "@/lib/drift/frontmatter";
import type { CallerAuthority } from "./caller-authority";
import type { CheckoutRemedyRefusal } from "./checkout-refusal";
import { LABEL_SHA_LENGTH, type EvidencePlacement } from "./evidence-placement";
import { remedyInstruction, type Placement } from "./placement-summary";

/**
 * Why I6 refused. A Checkout remedy when the checkout has to move; otherwise
 * git could not place a value (`anchor-unavailable`, retried), or the Page on
 * disk holds no frontmatter to read values from (`invalid`).
 */
export type MonotoneRefusal =
  | CheckoutRemedyRefusal
  | { code: "anchor-unavailable"; values: string[]; message: string }
  | { code: "invalid"; message: string };

export type MonotoneResult =
  | {
      ok: true;
      /**
       * The absent values a Missing-evidence confirmation let this write
       * replace, for the audit record. None until a confirmation can be
       * given: every absent wiki-repository value is refused.
       */
      replaced: string[];
    }
  | { ok: false; refusal: MonotoneRefusal };

/**
 * The coarsest FETCH_HEAD mtime granularity CodeWiki can meet: FAT's 2 s (SMB
 * and HFS+ keep 1 s). A refusal's read time is rounded down to it, so a fetch
 * made after the refusal always carries a truncated mtime at or past it.
 */
const READ_AT_GRANULARITY_MS = 2000;

/* -------------------------------------------------------------------------- */
/* The pre-write set                                                           */
/* -------------------------------------------------------------------------- */

/** A stored evidence value, absent, or a key holding something no stamp could be. */
type Stored = string | null | typeof UNREADABLE;
const UNREADABLE = Symbol("unreadable");

function storedValue(value: unknown): Stored {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" ? value : UNREADABLE;
}

/** The evidence values of frontmatter the YAML parser read. Null when a key held a non-string. */
function parsedValues(data: Record<string, unknown>): string[] | null {
  const generated = storedValue(data.generated_at_sha);
  const verified = storedValue(data.verified_at_sha);
  if (generated === UNREADABLE || verified === UNREADABLE) return null;
  const references: Array<{ located_at?: string }> = [];
  if (Array.isArray(data.references)) {
    for (const ref of data.references) {
      // An entry that is not a mapping names no Location commit.
      if (typeof ref !== "object" || ref === null || Array.isArray(ref)) continue;
      const at = storedValue((ref as Record<string, unknown>).located_at);
      if (at === UNREADABLE) return null;
      references.push(at === null ? {} : { located_at: at });
    }
  }
  return pageEvidenceValues({
    generated_at_sha: generated,
    verified_at_sha: verified,
    references,
  });
}

/**
 * One scalar as a line spells it: a quoted string, or the first token of a
 * plain one. Ending a plain scalar at whitespace leaves a trailing
 * ` # comment` off the value, and a `#` where a value would start opens a
 * comment, not a value. Taking the rest of the line instead would turn
 * `<sha> # stamped by CI` into one value no placement reads as a sha, so the
 * sha it holds would never be judged. A stamp has no spaces: its first token
 * is all of it.
 */
const SCALAR = String.raw`("[^"]*"|'[^']*'|[^\s#,}\]][^\s,}\]]*)`;
const TOP_LEVEL_STAMP = new RegExp(
  String.raw`^(generated_at_sha|verified_at_sha)[ \t]*:[ \t]*${SCALAR}?`,
);
/** Block (`located_at: x`, `- located_at: x`) and flow (`{…, located_at: x}`) spellings alike. */
const LOCATED_AT = new RegExp(String.raw`(?:^|[\s{,-])located_at[ \t]*:[ \t]*${SCALAR}`, "g");

function unquote(token: string | undefined): string {
  if (token === undefined) return "";
  return /^(["']).*\1$/.test(token) ? token.slice(1, -1) : token;
}

/**
 * The evidence values named in a frontmatter block, read line by line: the
 * fallback for YAML the parser rejects, or read into something other than a
 * string, as in-place regeneration salvages identity from the same bytes.
 * Format repair exists for exactly those Pages, and every value the block
 * still names stays in the set.
 */
function salvagedValues(block: string): string[] {
  let generated: string | null = null;
  let verified: string | null = null;
  const references: Array<{ located_at?: string }> = [];
  for (const line of block.split(/\r?\n/)) {
    const top = TOP_LEVEL_STAMP.exec(line);
    if (top) {
      const value = unquote(top[2]) || null;
      if (top[1] === "generated_at_sha") generated = value;
      else verified = value;
      continue;
    }
    for (const match of line.matchAll(LOCATED_AT)) {
      const value = unquote(match[1]);
      if (value) references.push({ located_at: value });
    }
  }
  return pageEvidenceValues({ generated_at_sha: generated, verified_at_sha: verified, references });
}

/** The frontmatter block between the fences, or null when the bytes have none. */
function frontmatterBlock(source: string): string | null {
  if (!source.startsWith("---")) return null;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return null;
  return source.slice(source.indexOf("\n") + 1, close);
}

/**
 * The evidence values a Page on disk holds: its Freshness anchor and every
 * Reference's `located_at`, first-seen order ({@link pageEvidenceValues}).
 * A null prior is a create, which holds none.
 *
 * The raw parse requotes first (`splitPageRaw`), so an unquoted all-digit or
 * exponent-shaped `located_at` stays the string it was written as instead of
 * turning into a number and dropping out of the set. YAML the parser rejects
 * is salvaged line by line rather than refused. Null only for bytes with no
 * frontmatter block at all, which the caller refuses as `invalid`.
 */
export function preWriteEvidenceValues(prior: string | null): string[] | null {
  if (prior === null) return [];
  const block = frontmatterBlock(prior);
  if (block === null) return null;
  const split = splitPageRaw(prior);
  return (split ? parsedValues(split.data) : null) ?? salvagedValues(block);
}

/* -------------------------------------------------------------------------- */
/* The check                                                                   */
/* -------------------------------------------------------------------------- */

type GitCause = "git-timed-out" | "git-failed" | "no-head";

function isGitCause(cause: Extract<Placement, { class: "unknown" }>["cause"]): cause is GitCause {
  return cause === "git-timed-out" || cause === "git-failed" || cause === "no-head";
}

function causeText(cause: GitCause, stamp: string): string {
  switch (cause) {
    case "git-timed-out":
      return "git timed out";
    case "git-failed":
      return "git failed";
    case "no-head":
      return `${stamp} is not a commit this clone reaches`;
  }
}

/**
 * Judge a stamp against the Page on disk. `stamp` is the full sha S the write
 * would record; `placement` is write-mode, opened on the same target, and
 * places every value against S (S itself first, so an S the clone does not
 * reach places nothing and asks git nothing).
 *
 * The refusal names the first remedy that applies, in the order the verdict's
 * Checkout remedy uses: pull (it may bring the missing history with it), then
 * fetch full history, then a retry for what git could not answer, then the
 * missing evidence of a wiki repository. No authority lifts any of them: until
 * a Missing-evidence confirmation can be given, every caller is judged alike.
 * `authority` is the input that confirmation will be checked against.
 */
export async function checkMonotoneCapture(input: {
  prior: string | null;
  stamp: string;
  placement: EvidencePlacement;
  authority: CallerAuthority;
  /** Epoch ms, for a refusal's read time. */
  now?: () => number;
}): Promise<MonotoneResult> {
  const values = preWriteEvidenceValues(input.prior);
  if (values === null) {
    return {
      ok: false,
      refusal: {
        code: "invalid",
        message:
          "The Page on disk has no frontmatter CodeWiki can read, so it cannot tell which " +
          "evidence this write would replace (ADR-0059, Monotone capture). Restore its " +
          "frontmatter, then write again. Nothing was written.",
      },
    };
  }
  if (values.length === 0) return { ok: true, replaced: [] };

  const placed = await input.placement.place(values, { against: input.stamp });
  const newer: string[] = [];
  const shallow: string[] = [];
  const missing: string[] = [];
  const unanswered: string[] = [];
  let cause: GitCause | null = null;
  for (const value of values) {
    const placement = placed.get(value) ?? { class: "unknown", cause: "git-failed" };
    switch (placement.class) {
      case "newer":
        newer.push(value);
        break;
      case "shallow":
        shallow.push(value);
        break;
      case "absent":
        if (placement.proof === "wiki-repository") missing.push(value);
        break;
      case "unknown":
        if (isGitCause(placement.cause)) {
          unanswered.push(value);
          cause ??= placement.cause;
        }
        break;
      case "line":
      case "off-line":
        break;
    }
  }

  const stamp = input.stamp.slice(0, LABEL_SHA_LENGTH);
  const trunk = input.placement.facts.trunk;
  const listed = (list: readonly string[]) => list.join(", ");
  if (newer.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "checkout-behind",
        remedy: "pull",
        values: newer,
        readAt: null,
        message:
          `This Page holds evidence newer than ${stamp}, the commit this write would stamp ` +
          `(${listed(newer)}). Stamping it would move the Page's evidence behind what it ` +
          `already records (ADR-0059, Monotone capture). ${remedyInstruction("pull", trunk)} ` +
          `Nothing was written.`,
      },
    };
  }
  if (shallow.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "shallow-history",
        remedy: "fetch-full-history",
        values: shallow,
        readAt: null,
        message:
          `This clone is shallow, so CodeWiki cannot tell whether evidence this Page holds ` +
          `(${listed(shallow)}) is older than ${stamp}, the commit this write would stamp, and ` +
          `a stamp must never move a Page's evidence backward (ADR-0059, Monotone capture). ` +
          `${remedyInstruction("fetch-full-history", trunk)} Nothing was written.`,
      },
    };
  }
  if (cause !== null) {
    return {
      ok: false,
      refusal: {
        code: "anchor-unavailable",
        values: unanswered,
        message:
          `Git could not place evidence this Page holds (${listed(unanswered)}: ` +
          `${causeText(cause, stamp)}) against ${stamp}, the commit this write would stamp, so ` +
          `CodeWiki cannot tell whether the write would move the Page's evidence backward ` +
          `(ADR-0059, Monotone capture). Nothing was written. Retry.`,
      },
    };
  }
  if (missing.length > 0) {
    const now = input.now ?? Date.now;
    return {
      ok: false,
      refusal: {
        code: "evidence-missing",
        remedy: null,
        values: missing,
        readAt: Math.floor(now() / READ_AT_GRANULARITY_MS) * READ_AT_GRANULARITY_MS,
        message:
          `This Page holds evidence the code repository's clone does not have ` +
          `(${listed(missing)}). The wiki lives in a repository of its own, so that evidence ` +
          `may simply be newer than the clone's last fetch, and replacing it could move the ` +
          `Page's evidence backward (ADR-0059, Monotone capture). Fetch the code repository in ` +
          `its main checkout and write again: if the evidence is still missing after that ` +
          `fetch, it was never on ${trunk ?? "the trunk"}, and a write may replace it only ` +
          `after a human confirms so (a Missing-evidence confirmation). Nothing was written.`,
      },
    };
  }
  return { ok: true, replaced: [] };
}
