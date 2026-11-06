/**
 * The vocabulary and pure policy both GitPort adapters share.
 *
 * {@link systemGit} and the fake in `src/test/fake-git.ts` have to agree on
 * more than a TypeScript interface: the shapes a sha or a refname must have
 * before it can reach argv (ADR-0059), how a failure is told apart from an
 * absence ({@link GitAnswer}), and the **Tracking ref** resolution order
 * (ADR-0040, ADR-0059). They live here, not in the module that implements the
 * real port, so that the fake cannot model a policy the real adapter does not
 * have, and so that the fake itself stays out of the production module.
 *
 * Nothing here spawns a process or reads the filesystem.
 */

import { createHash } from "node:crypto";

/**
 * An abbreviated-or-full git object name — the only shape allowed onto a git
 * argv. Shas arrive from `.codewiki/*.mdx` frontmatter, i.e. from whatever
 * repo the user pointed CodeWiki at, and an argv element beginning with `-` is
 * still an *option* to git no matter that no shell saw it: a
 * `generated_at_sha` of `--output=<path>` makes `git diff` truncate that path.
 * Hex-only admits no option token at all. Four is git's own minimum
 * abbreviation length, so nothing this rejects could have resolved anyway.
 */
export const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

export function isSha(sha: string): boolean {
  return SHA_PATTERN.test(sha);
}

/**
 * A revision name a person typed (`origin/main`, `HEAD~3`, a sha), allowed
 * onto argv only behind `--end-of-options`. Anything shaped like an option,
 * or holding whitespace or NUL, is refused before git sees it.
 */
export function isRevisionName(revision: string): boolean {
  return revision !== "" && !revision.startsWith("-") && !/[\s\0]/.test(revision);
}

/**
 * A full object name: 40 hex digits (SHA-1) or 64 (SHA-256). The placement
 * primitives take nothing shorter. A stored abbreviation is a value placement
 * has not resolved yet, and git would resolve it against every object in the
 * store, reachable or not; placement resolves it against a first-parent line
 * or the reachable set first and hands git only the full name git printed
 * (ADR-0059: no stored sha reaches argv unplaced).
 */
export const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function isFullSha(sha: string): boolean {
  return FULL_SHA_PATTERN.test(sha);
}

/**
 * A local branch name allowed onto a git argv. The **Trunk** (ADR-0040) is
 * declared in a wiki's committed `policy.json`, so it reaches this seam from a
 * shared, hand-editable file — the same untrusted-input position frontmatter
 * shas occupy, and it gets the same treatment. Every ref below is passed fully
 * qualified (`refs/heads/<branch>`), so a leading `-` could not become an
 * option token in any case; this guard is what turns a nonsense policy value
 * into a clean caller-facing error instead of an opaque git failure.
 */
export const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

export function isBranchName(name: string): boolean {
  return (
    BRANCH_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock")
  );
}

/** A fully qualified ref (`refs/heads/main`, `refs/remotes/origin/main`) allowed onto argv. */
export function isFullRefname(ref: string): boolean {
  return ref.startsWith("refs/") && isBranchName(ref);
}

/**
 * A remote name allowed into a tracking-ref candidate. It arrives from
 * `CODEWIKI_TRUNK_REMOTE`, so it gets the same shape check a policy value does;
 * slashes are refused because the remote is joined to the trunk with one.
 */
export const REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The env override naming which remote holds the trunk's tracking ref. */
export const TRUNK_REMOTE_ENV = "CODEWIKI_TRUNK_REMOTE";

/**
 * The remote {@link TRUNK_REMOTE_ENV} names, or undefined when it is unset or
 * blank. Read only as a port's default: a caller that knows its remote gives
 * it to the port instead of setting the variable for the whole process.
 */
export function trunkRemoteFromEnv(): string | undefined {
  return process.env[TRUNK_REMOTE_ENV]?.trim() || undefined;
}

/** One git spawn's outcome, with the three failures told apart. */
export type GitRun =
  | { ok: true; stdout: string }
  | {
      ok: false;
      /**
       * - `timeout`: killed at the deadline, or its output outgrew the buffer.
       *   Both mean the repository is too large to answer within bounds, which
       *   a caller must never read as "not there".
       * - `exit`: git ran and exited nonzero; `code` is its status (null when
       *   a signal this runner did not send ended it).
       * - `spawn`: git never ran; `code` is the errno name, such as `ENOENT`
       *   for a missing binary or working directory.
       */
      kind: "timeout" | "exit" | "spawn";
      code: number | string | null;
      stderr: string;
    };

/**
 * A placement primitive's answer. `git-timed-out` covers a walk too large to
 * finish or to buffer; `git-failed` covers everything else git refused,
 * including input rejected before it reached argv.
 */
export type GitAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; cause: "git-timed-out" | "git-failed" };

export type GitUnanswered = Extract<GitAnswer<never>, { ok: false }>;

export const GIT_FAILED: GitUnanswered = { ok: false, cause: "git-failed" };
export const GIT_TIMED_OUT: GitUnanswered = { ok: false, cause: "git-timed-out" };

export function answered<T>(value: T): GitAnswer<T> {
  return { ok: true, value };
}

export function unanswered(result: Extract<GitRun, { ok: false }>): GitUnanswered {
  return result.kind === "timeout" ? GIT_TIMED_OUT : GIT_FAILED;
}

/** Why git could not answer a probe: {@link GitAnswer}'s failure causes. */
export type GitCause = GitUnanswered["cause"];

/**
 * A clone's **Tracking ref** for its trunk, or why it cannot be named. `ref`
 * is `<remote>/<branch>` without `refs/remotes/`, null when the clone has none
 * (local-only, never fetched) or git could not say. `unanswered` tells those
 * two apart: it is set when a probe failed or timed out, so the clone may well
 * have a Tracking ref. A stamp must lie on the Tracking ref's line whenever
 * one exists (I2, ADR-0059), so "could not tell" may never be read as "none"
 * there. `error` is a configuration error the reader must fix, worded for
 * them.
 */
export type TrackingRefResolution =
  | { ok: true; ref: string }
  | { ok: true; ref: null; unanswered?: GitCause }
  | { ok: false; error: string };

/**
 * The **Tracking ref** resolution order (ADR-0059), shared by both adapters so
 * the fake cannot model a different policy from the real one:
 *
 *   1. `refs/remotes/<remote>/<trunk>` when the port names a trunk remote
 *      (`$CODEWIKI_TRUNK_REMOTE` by default). It is then the only candidate:
 *      a value that is not a remote name, or a ref this clone lacks, is a
 *      configuration error naming the variable, never a fallthrough. The variable is an explicit override, not one side
 *      of a precedence chain (ADR-0040:30); an override that silently lost to
 *      another remote would measure against a ref its owner ruled out;
 *   2. the configured upstream of `refs/heads/<trunk>` (`git branch -u`), when
 *      it is a remote-tracking ref this clone holds — a fork's clone tracking
 *      `upstream/main` is measured against that, not against its own `origin`;
 *   3. `refs/remotes/origin/<trunk>`;
 *   4. none.
 *
 * Per clone, never in `policy.json`: which remote holds the canonical trunk is
 * a fact about one checkout's remotes, and two developers sharing a wiki can
 * legitimately name it differently (CONTEXT.md, **Wiki policy**). Whichever
 * wins is named in every label, so falling through never misattributes. The
 * reads project on it, and a stamp must lie on its first-parent line (I2).
 *
 * A probe git could not answer (a timeout, lock contention, no repository)
 * ends the resolution with no ref, carrying the probe's cause in
 * `unanswered`. It is not a configuration error, because the setting may be
 * right and the reader has nothing to fix; it is not a reason to fall
 * through, because a candidate that could not be checked might be the one
 * that should have won; and it is not "none", because a stamp check that
 * read it as none would verify HEAD against the local trunk while a Tracking
 * ref it must lie on may exist (I2).
 */
export async function resolveTrackingRef(
  trunk: string,
  probe: {
    /** The trunk's configured upstream as `<remote>/<branch>`, null when none is configured. */
    upstream(): Promise<GitAnswer<string | null>>;
    /** Does `refs/remotes/<ref>` exist? */
    exists(ref: string): Promise<GitAnswer<boolean>>;
  },
  /** The trunk remote the port is pinned to, if any (step 1). */
  remote: string | undefined,
): Promise<TrackingRefResolution> {
  const none: TrackingRefResolution = { ok: true, ref: null };
  const unknown = (cause: GitCause): TrackingRefResolution => ({
    ok: true,
    ref: null,
    unanswered: cause,
  });
  if (!isBranchName(trunk)) return none;
  if (remote) {
    const ref = `${remote}/${trunk}`;
    if (!REMOTE_PATTERN.test(remote) || !isBranchName(ref)) {
      return {
        ok: false,
        error:
          `${TRUNK_REMOTE_ENV} is ${JSON.stringify(remote)}, which is not a remote name. ` +
          `Set it to the remote that holds the canonical ${trunk}, or unset it.`,
      };
    }
    const found = await probe.exists(ref);
    if (!found.ok) return unknown(found.cause);
    if (found.value) return { ok: true, ref };
    return {
      ok: false,
      error:
        `${TRUNK_REMOTE_ENV} names the remote "${remote}", but this clone has no ` +
        `refs/remotes/${ref}. Fetch that remote, or unset ${TRUNK_REMOTE_ENV}.`,
    };
  }
  const upstream = await probe.upstream();
  if (!upstream.ok) return unknown(upstream.cause);
  for (const candidate of [upstream.value, `origin/${trunk}`]) {
    if (!candidate || !isBranchName(candidate)) continue;
    const found = await probe.exists(candidate);
    if (!found.ok) return unknown(found.cause);
    if (found.value) return { ok: true, ref: candidate };
  }
  return none;
}

/** {@link RepoFacts.shallowKey} for the given shallow-file bytes. */
export function shallowKeyOf(bytes: string | Buffer): string {
  return `shallow:${createHash("sha1").update(bytes).digest("hex")}`;
}

/**
 * The digest {@link GitPort.refsDigest} answers: one `<sha> <refname>` line
 * each, in git's refname order, so the real and fake adapters agree on it.
 */
export function refsDigestOf(lines: readonly string[]): string {
  return createHash("sha1").update(lines.map((line) => `${line}\n`).join("")).digest("hex");
}

/** Is every {@link GitPort.compareWithTrackingRef} pin given a full sha? An absent pin is. */
export function pinsAreFull(...pins: (string | undefined)[]): boolean {
  return pins.every((pin) => pin === undefined || isFullSha(pin));
}

/** What a FETCH_HEAD line must name to date a fetch of one Tracking ref. */
export type TrackedFetch = {
  /** The remote's branch, as FETCH_HEAD names it: `branch '<branch>' of …`. */
  branch: string;
  /** The remote's URL as FETCH_HEAD records it ({@link fetchHeadUrl}). */
  url: string;
  /** The full sha the tracking ref holds now. */
  sha: string;
};

/**
 * Does one FETCH_HEAD's content record a fetch of this Tracking ref, at the
 * value the ref still holds? Each line is `<sha>\t<not-for-merge or empty>\t
 * branch '<branch>' of <url>`.
 *
 * The sha has to match as well as the name. A line at another sha means the
 * ref has moved since (a push, a later fetch from elsewhere) or that fetch did
 * not move it at all (a fetch by URL writes FETCH_HEAD but no tracking ref),
 * and either way this file does not date the value the comparison reads.
 */
export function recordsTrackedFetch(content: string, want: TrackedFetch): boolean {
  const note = `branch '${want.branch}' of ${want.url}`;
  return content.split(/\r?\n/).some((line) => {
    const [sha, , ...rest] = line.split("\t");
    return sha?.toLowerCase() === want.sha && rest.join("\t") === note;
  });
}
