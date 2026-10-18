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
 * In a wiki repository a write goes ahead over an absent value only under a
 * human's **Missing-evidence confirmation**, which this module also checks.
 * It validates against `<git-common-dir>/FETCH_HEAD` alone: by the user's
 * decision of 2026-09-25 a fetch run from a linked worktree never counts, so
 * every text here that asks for a fetch before confirming names the main
 * checkout, by its path, or `git --git-dir=<common dir> fetch` where the
 * clone has none (a bare repository with worktrees, a separate git dir).
 *
 * This module words every I6 refusal, and every confirmation refusal, so
 * every surface prints the same bytes. Server-only: placement spawns git.
 */

import { join } from "node:path";
import { pageEvidenceValues } from "@/lib/drift/baseline";
import { splitPageRaw } from "@/lib/drift/frontmatter";
import { mainCheckoutOf, systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import { mayConfirmMissingEvidence, type CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import type { CheckoutRemedyRefusal, MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";
import { LABEL_SHA_LENGTH, type CloneFacts, type EvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import { remedyInstruction, type Placement } from "@/lib/wiki/citations/placement-summary";

export type { MissingEvidenceConfirmation };

/**
 * Why I6 refused. A Checkout remedy when the checkout has to move; otherwise
 * git could not place a value (`anchor-unavailable`, retried), a
 * confirmation was given where none applies (`invalid`), or the caller may
 * not confirm (`forbidden`).
 */
export type MonotoneRefusal =
  | CheckoutRemedyRefusal
  | { code: "anchor-unavailable"; values: string[]; message: string }
  | { code: "invalid"; message: string }
  | { code: "forbidden"; message: string };

export type MonotoneResult =
  | {
      ok: true;
      /**
       * The absent values a Missing-evidence confirmation let this write go
       * ahead over, exactly as the Page stored them, for the audit record
       * (P6's `CodeWiki-Evidence-Replaced` trailer). Empty without a
       * confirmation. An anchor stamp replaces every one of them; a Location
       * stamp replaces at most its own Reference's, and the Page keeps the
       * rest, so that trailer words them as confirmed absent rather than
       * replaced.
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
 * is salvaged line by line rather than refused. Bytes with no frontmatter
 * block at all (no fences, or one never closed) are salvaged the same way,
 * over the whole file: format repair exists to give such a Page frontmatter
 * again, and refusing it would strand the Page, while any stamp-shaped value
 * the bytes still name is judged. A line of prose that merely looks like one
 * can only add a value to judge, never hide one.
 */
export function preWriteEvidenceValues(prior: string | null): string[] {
  if (prior === null) return [];
  const block = frontmatterBlock(prior);
  if (block === null) return salvagedValues(prior);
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

/* -------------------------------------------------------------------------- */
/* The words                                                                   */
/* -------------------------------------------------------------------------- */

const listed = (list: readonly string[]) => list.join(", ");

/**
 * A path as every shell a human may paste the command into reads it: with
 * forward slashes, which git accepts on Windows too, since Git Bash (Git for
 * Windows' own shell) drops every unquoted backslash; quoted once it holds
 * whitespace, which bash, cmd and PowerShell all unquote alike.
 */
function shellPath(path: string): string {
  const posix = toPosixPath(path);
  return /\s/.test(posix) ? `"${posix}"` : posix;
}

/**
 * The fetch a human runs before confirming, in the one wording every
 * confirmation-bound refusal uses: `git fetch <remote>` in the main checkout,
 * by its path, since only the common dir's FETCH_HEAD validates a
 * confirmation; `git --git-dir=<commonDir> fetch <remote>` where the clone has
 * no main checkout (a bare repository with worktrees, a separate git dir).
 * With no Tracking ref there is nothing to fetch that could be recorded, so
 * it says how to get one. The static texts that cannot see the clone word
 * both layouts at once (`NO_MAIN_CHECKOUT_FETCH`).
 */
function fetchStep(facts: CloneFacts): string {
  const trunk = facts.trunk ?? "the trunk";
  if (!facts.tracking) {
    return (
      `This clone has no Tracking ref for ${trunk}, so no fetch of it can be recorded: add ` +
      `the remote that holds ${trunk} (or set ${TRUNK_REMOTE_ENV} to it), then fetch it in ` +
      `the code repository's main checkout.`
    );
  }
  const remote = facts.tracking.ref.slice(0, facts.tracking.ref.indexOf("/"));
  const main = facts.commonDir === null ? null : mainCheckoutOf(facts.commonDir);
  const run =
    main !== null
      ? `Run \`git fetch ${remote}\` in the code repository's main checkout (${main})`
      : facts.commonDir !== null
        ? `Run \`git --git-dir=${shellPath(facts.commonDir)} fetch ${remote}\``
        : `Run \`git fetch ${remote}\` in the code repository's main checkout`;
  return `${run}; a fetch run from a linked worktree writes its own FETCH_HEAD, which does not count.`;
}

/**
 * What a human confirming missing evidence must check first when the wiki
 * records no `code.root` yet (ADR-0059:27): the basis fact "code identity not
 * recorded", said where the confirmation is given. The write it lets through
 * records this clone's root, so a confirmation from a clone of the wrong
 * repository would pin the wrong one.
 */
export const CODE_IDENTITY_BEFORE_CONFIRMING =
  "This wiki records no code repository yet (code identity not recorded), and the first " +
  "write accepted here records this clone's: check that this clone is the code repository " +
  "the wiki documents before confirming.";

/** Who a refused confirmation came from, for its refusal. */
function confirmer(authority: CallerAuthority): string {
  switch (authority) {
    case "direct":
      return "the Agent that changed the code";
    case "unattended":
      return "an Unattended run";
    default:
      return "this caller";
  }
}

/**
 * Why a write refuses a Missing-evidence confirmation it has no use for, in
 * the one wording every surface prints (ADR-0059): a create replaces no
 * evidence, a write that stamps nothing (a carry, `stampless` naming its
 * kind) keeps the evidence the Page holds, and an in-repo wiki proves a value
 * its clone lacks off-trunk, so it never needs one. Either way the caller
 * writes again without one. Generation refuses a create's confirmation before
 * an Agent is paid; Publication refuses a carry's before any placement, and
 * an in-repo repair's once the repair's own placement has decided the shape,
 * since only that placement says whether the repair stamps a Location
 * commit; Monotone capture refuses an in-repo stamp's. Each prints these
 * bytes.
 */
export function confirmationMisuseMessage(
  write: "create" | "in-repo" | { stampless: string },
): string {
  if (write === "in-repo") {
    return (
      "A Missing-evidence confirmation answers only a wiki repository's missing evidence " +
      "(ADR-0059). This wiki belongs to the code repository's own history, where a value the " +
      "clone lacks is proven off-trunk and replaced without one: write again without the " +
      "confirmation. Nothing was written."
    );
  }
  const what =
    write === "create"
      ? "A create replaces no evidence"
      : `A ${write.stampless} write stamps nothing`;
  return (
    `${what}, so it takes no Missing-evidence confirmation (ADR-0059). Write again without ` +
    `one. Nothing was written.`
  );
}

/* -------------------------------------------------------------------------- */
/* The check                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A confirmation's standing before anything is placed: only a human may
 * give one, only a write over a Page on disk replaces evidence, and only a
 * wiki repository can lack evidence that was ever on the trunk. Null when it
 * may be checked against the values.
 */
function confirmationRefusal(
  confirmation: MissingEvidenceConfirmation,
  input: { prior: string | null; authority: CallerAuthority; facts: CloneFacts },
): MonotoneRefusal | null {
  const trunk = input.facts.trunk ?? "the trunk";
  if (!mayConfirmMissingEvidence(input.authority)) {
    const one = confirmation.shas.length === 1;
    // The fetch is this clone's, worded as every confirmation-bound refusal
    // words it: the main checkout, or the common dir where there is none.
    return {
      code: "forbidden",
      message:
        `Only a human can confirm missing evidence (ADR-0059): ${confirmer(input.authority)} ` +
        `cannot vouch that ${listed(confirmation.shas)} ${one ? "was" : "were"} never on ${trunk}. ` +
        `Hand ${one ? "it" : "them"} to a human to fetch and confirm in CodeWiki. ` +
        `${fetchStep(input.facts)} Nothing was written.`,
    };
  }
  if (input.prior === null) {
    return { code: "invalid", message: confirmationMisuseMessage("create") };
  }
  const { shape } = input.facts;
  if (shape.kind === "in-repo") {
    return { code: "invalid", message: confirmationMisuseMessage("in-repo") };
  }
  if (shape.kind !== "wiki-repository") {
    return {
      code: "invalid",
      message:
        `CodeWiki could not tell whether this wiki is part of the code repository's history ` +
        `(${shape.why}), so it cannot accept a Missing-evidence confirmation (ADR-0059). ` +
        `Nothing was written.`,
    };
  }
  return null;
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
 * missing evidence of a wiki repository. No authority lifts the first three.
 * The last is lifted only by a human's {@link MissingEvidenceConfirmation}
 * that holds on every count (ADR-0059):
 *
 * 1. the caller is a human (`forbidden` otherwise);
 * 2. the write replaces a Page on disk, in a wiki repository (`invalid`
 *    otherwise: an in-repo clone proves an absent value off-trunk and needs
 *    no confirmation);
 * 3. it names every value this write's placement finds absent; a value that
 *    has since arrived was judged above by its new class;
 * 4. the clone has a Tracking ref, and the FETCH_HEAD in its git common dir
 *    (the main checkout's, never a linked worktree's) records a fetch of it
 *    at or after `readAt`, at the tip this placement judged the values
 *    against, which the ref still holds ({@link GitPort.fetchedSince}).
 *
 * A confirmation failing 3 or 4 is refused as `evidence-missing` with a new
 * read time, which the human answers with a fresh fetch; git failing to say
 * is `anchor-unavailable`, retried. Every refusal lists all the missing
 * values, so a confirmation re-sent from it names each one.
 *
 * `stamps` says what S becomes on the Page, for the refusal's words alone:
 * an anchor stamp replaces every evidence value the Page holds, so a
 * confirmation lets it replace the missing ones; a Location stamp (a repair
 * in a wiki repository) replaces only the re-pointed Reference's own, so the
 * confirmation lets the repair go ahead, and any other missing value stays
 * until a write that replaces it.
 */
export async function checkMonotoneCapture(input: {
  prior: string | null;
  stamp: string;
  placement: EvidencePlacement;
  authority: CallerAuthority;
  /** A human's confirmation that the Page's missing evidence was never on the trunk. */
  confirmation?: MissingEvidenceConfirmation;
  /** Asks whether the main checkout fetched since the confirmation's read time. */
  git?: GitPort;
  /** What S becomes on the Page: the Freshness anchor (the default), or a Location commit. */
  stamps?: "anchor" | "location";
  /** Epoch ms, for a refusal's read time. */
  now?: () => number;
}): Promise<MonotoneResult> {
  const values = preWriteEvidenceValues(input.prior);
  const { facts } = input.placement;
  const { confirmation } = input;
  if (confirmation) {
    const refused = confirmationRefusal(confirmation, {
      prior: input.prior,
      authority: input.authority,
      facts,
    });
    if (refused) return { ok: false, refusal: refused };
  }
  if (values.length === 0) return { ok: true, replaced: [] };

  const placed = await input.placement.place(values, { against: input.stamp });
  const newer: string[] = [];
  const shallow: string[] = [];
  const missing: string[] = [];
  const undecided: string[] = [];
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
        else if (placement.proof === "undecided") undecided.push(value);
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
  const trunk = facts.trunk;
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
  if (undecided.length > 0) {
    // Absence in a shape CodeWiki could not decide proves nothing, and no
    // confirmation is taken there (see confirmationRefusal). resolveAnchor
    // refuses such a stamp first; this is reached only when this placement
    // decided less than the one the anchor was resolved on, a git failure
    // in between, so it fails closed as retryable, and the retry resolves
    // the anchor again, naming the layout if that is the cause.
    const why = facts.shape.kind === "unknown" ? ` ${facts.shape.why}` : "";
    return {
      ok: false,
      refusal: {
        code: "anchor-unavailable",
        values: undecided,
        message:
          `CodeWiki could not decide where the wiki dir sits relative to the code repository, ` +
          `so it cannot tell whether evidence this Page holds and this clone lacks ` +
          `(${listed(undecided)}) was ever on ${trunk ?? "the trunk"}, nor whether the write ` +
          `would move the Page's evidence backward (ADR-0059, Monotone capture).${why} ` +
          `Nothing was written. Retry.`,
      },
    };
  }
  if (missing.length === 0) return { ok: true, replaced: [] };

  const now = input.now ?? Date.now;
  // A wiki that records no code.root yet takes this clone's from the first
  // interactive stamp accepted here (ADR-0059:27), a confirmed one included,
  // and nothing detects a wrong one afterwards. Every refusal a human
  // confirms from says so, since the step that shows it is where the
  // decision is made.
  const identity =
    facts.codeRoot.state === "not-recorded" ? ` ${CODE_IDENTITY_BEFORE_CONFIRMING}` : "";
  // Each refusal is a new read, and a confirmation answers that one: the
  // human fetches after it, so the fetch the next confirmation rests on
  // postdates the values it names. `why` is the refusal up to its closing
  // "Nothing was written.", which follows the identity note.
  const missingRefusal = (why: string): MonotoneResult => ({
    ok: false,
    refusal: {
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values: missing,
      readAt: Math.floor(now() / READ_AT_GRANULARITY_MS) * READ_AT_GRANULARITY_MS,
      message: `${why}${identity} Nothing was written.`,
    },
  });
  const onTrunk = trunk ?? "the trunk";
  const step = fetchStep(facts);
  if (!confirmation) {
    // Only an anchor stamp replaces every missing value. A repair's Location
    // stamp replaces at most its own Reference's, so a confirmation there
    // lets the repair go ahead, and any other missing value stays; "replace"
    // would promise what that write cannot do.
    const lets =
      input.stamps === "location"
        ? `to let this repair go ahead. A repair replaces only the Location commit of the ` +
          `Reference it re-points: any other missing value stays on the Page, which reads as ` +
          `missing evidence until a write replaces it (a regeneration, refresh or Revalidation).`
        : `for a write to replace it.`;
    return missingRefusal(
      `This Page holds evidence the code repository's clone does not have ` +
        `(${listed(missing)}). The wiki is not part of this clone's history (a Wiki ` +
        `repository), so that evidence may simply be newer than the clone's last fetch, and ` +
        `writing over it could move the Page's evidence backward (ADR-0059, Monotone ` +
        `capture). ${step} If the evidence is still missing after that fetch, it was never ` +
        `on ${onTrunk}, and a human may confirm so in CodeWiki (a Missing-evidence ` +
        `confirmation) ${lets}`,
    );
  }

  const named = new Set(confirmation.shas.map((sha) => sha.trim().toLowerCase()));
  const unnamed = missing.filter((value) => !named.has(value.trim().toLowerCase()));
  if (unnamed.length > 0) {
    return missingRefusal(
      `This Missing-evidence confirmation does not name ${listed(unnamed)}, which this Page ` +
        `also holds and the code repository's clone does not have; a confirmation names every ` +
        `missing value (${listed(missing)}) (ADR-0059). ${step} Then confirm them all again.`,
    );
  }
  if (!facts.tracking) {
    return missingRefusal(
      `CodeWiki cannot check this Missing-evidence confirmation (ADR-0059). ${step} Then ` +
        `confirm again.`,
    );
  }
  // Bound to the tip this placement judged the values against, not the ref
  // as it stands now: a fetch landing since then (an autofetch, the human's
  // own fetch racing this write) is recorded at a new tip it may have
  // brought a missing value onto, and must send the next write back through
  // placement rather than vouch for an absence it no longer describes.
  const fetched = await (input.git ?? systemGit).fetchedSince(
    facts.cwd,
    facts.tracking.ref,
    confirmation.readAt,
    { atSha: facts.tracking.tip },
  );
  if (!fetched.ok) {
    return {
      ok: false,
      refusal: {
        code: "anchor-unavailable",
        values: missing,
        message:
          `Git could not read whether ${facts.tracking.ref} was fetched since this ` +
          `Missing-evidence confirmation's refusal was read (${
            fetched.cause === "git-timed-out" ? "git timed out" : "git failed"
          }), so CodeWiki cannot accept it (ADR-0059). Nothing was written. Retry.`,
      },
    };
  }
  if (!fetched.value) {
    const record =
      facts.commonDir === null ? "the clone's FETCH_HEAD" : join(facts.commonDir, "FETCH_HEAD");
    return missingRefusal(
      `No fetch of ${facts.tracking.ref} at ${facts.tracking.tip.slice(0, LABEL_SHA_LENGTH)}, ` +
        `the tip this write judged its evidence against, is recorded in ${record} since the ` +
        `refusal this Missing-evidence confirmation answers was read, so nothing shows that ` +
        `${listed(missing)} ${missing.length === 1 ? "is" : "are"} still missing after a fetch ` +
        `(ADR-0059). ${step} Then confirm again.`,
    );
  }
  return { ok: true, replaced: missing };
}
