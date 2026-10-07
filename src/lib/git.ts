/**
 * The GitPort — CodeWiki's one seam to git.
 *
 * Every feature that consults the target repo's history (drift detection's
 * changed-file baseline, repair's rename/`git show`
 * archaeology, the `generated_at_sha` stamp, code-graph file listing, Evidence
 * placement) speaks to git through this interface instead of hand-rolling a
 * child process. Consumers accept an optional `git: GitPort` defaulting to
 * {@link systemGit} — the same injection discipline as drift's
 * `SymbolResolver` — so tests can substitute {@link createFakeGit} instead of
 * building temp repos.
 *
 * One policy, owned here and nowhere else:
 *   - one runner ({@link runGit}) spawns every git process, and none of them
 *     fetches: CodeWiki reads git state and never moves it (ADR-0059). Each
 *     spawn merges `GIT_NO_LAZY_FETCH=1` into this process's environment, so
 *     on git 2.45 and later a partial clone's missing object is an error
 *     rather than a network read. Older git ignores the variable, which is why
 *     callers gate historical reads on the clone's filter and version as well;
 *   - a failure reads one of two ways. The long-standing calls degrade to
 *     `null` on any git failure (not a repo, unknown sha, timeout), and
 *     callers map `null` to their own domain default. The placement primitives
 *     answer a {@link GitAnswer} instead, because a walk that ran out of time
 *     and one git refused lead to different verdicts: a repository too large
 *     to answer in bounds must never read as "absent";
 *   - a hung git (network FS, lock contention) must never pin a request:
 *     every call carries a timeout;
 *   - args pass as discrete argv elements (`execFile`, no shell), so shas and
 *     paths never meet quoting/escape pathology — but `execFile` only defeats
 *     the *shell*, not git's own option parsing, so every caller-supplied sha
 *     is shape-checked here before it can become argv (see {@link isSha}), and
 *     the placement primitives take only full shas git itself printed
 *     ({@link isFullSha});
 *   - returned paths are repo-relative posix, matching how frontmatter
 *     References and the routing map store them.
 */

import { execFile as execFileCb } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { toPosixPath } from "@/lib/util/path";

const execFile = promisify(execFileCb);

const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The env var that sets {@link historyTimeoutMs}, in milliseconds. A repository
 * whose history walks outgrow the default raises it here rather than reading
 * every Lag and hashless Drift as "git timed out".
 */
export const GIT_HISTORY_TIMEOUT_ENV = "CODEWIKI_GIT_HISTORY_TIMEOUT_MS";
const HISTORY_TIMEOUT_MS = 120_000;

/**
 * The deadline for reads whose cost grows with history rather than with the
 * work tree: the first-parent and reachable-set walks, the trunk log Lag
 * counts on, and the diffs and blob reads against a historical commit (design
 * P7). Probes keep {@link TIMEOUT_MS}: a ref lookup that takes 30 s is a hung
 * git, while a full walk of a large repository can honestly need longer. Read
 * per call, so a changed variable is honoured; an unusable value falls back to
 * the default.
 */
export function historyTimeoutMs(): number {
  const raw = process.env[GIT_HISTORY_TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return HISTORY_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1_000 ? value : HISTORY_TIMEOUT_MS;
}

/** {@link runGit} under {@link historyTimeoutMs}. */
function runHistoryGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  return runGit(cwd, args, { timeoutMs: historyTimeoutMs() });
}

/**
 * An abbreviated-or-full git object name — the only shape allowed onto a git
 * argv. Shas arrive from `.codewiki/*.mdx` frontmatter, i.e. from whatever
 * repo the user pointed CodeWiki at, and an argv element beginning with `-` is
 * still an *option* to git no matter that no shell saw it: a
 * `generated_at_sha` of `--output=<path>` makes `git diff` truncate that path.
 * Hex-only admits no option token at all. Four is git's own minimum
 * abbreviation length, so nothing this rejects could have resolved anyway.
 */
const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

function isSha(sha: string): boolean {
  return SHA_PATTERN.test(sha);
}

/**
 * A full object name: 40 hex digits (SHA-1) or 64 (SHA-256). The placement
 * primitives take nothing shorter. A stored abbreviation is a value placement
 * has not resolved yet, and git would resolve it against every object in the
 * store, reachable or not; placement resolves it against a first-parent line
 * or the reachable set first and hands git only the full name git printed
 * (ADR-0059: no stored sha reaches argv unplaced).
 */
const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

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
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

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
function isFullRefname(ref: string): boolean {
  return ref.startsWith("refs/") && isBranchName(ref);
}

/**
 * A remote name allowed into a tracking-ref candidate. It arrives from
 * `CODEWIKI_TRUNK_REMOTE`, so it gets the same shape check a policy value does;
 * slashes are refused because the remote is joined to the trunk with one.
 */
const REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The env override naming which remote holds the trunk's tracking ref. */
export const TRUNK_REMOTE_ENV = "CODEWIKI_TRUNK_REMOTE";

/* ------------------------------------------------------------------------- */
/* The runner                                                                */
/* ------------------------------------------------------------------------- */

/**
 * The variable git 2.45 and later honour by refusing to fetch a missing object
 * from a promisor remote. Set on every spawn (ADR-0059).
 */
const LAZY_FETCH_ENV = "GIT_NO_LAZY_FETCH";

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
 * This process's environment with `GIT_NO_LAZY_FETCH=1` merged in. Merged,
 * never replaced: `Path`/`PATH`, `HOME` and any `GIT_*` the user set (a
 * `GIT_SSH_COMMAND`, a test harness's `GIT_CONFIG_GLOBAL`) must reach git
 * unchanged. Built per spawn, so a variable changed since startup is honoured.
 * On Windows, where names are case-insensitive, Node passes the first of
 * several equal names in sorted order, which is always this all-caps one.
 */
function spawnEnv(): NodeJS.ProcessEnv {
  return { ...process.env, [LAZY_FETCH_ENV]: "1" };
}

/**
 * Spawn `git args` in `cwd`: the one place a git process starts. Resolves on
 * every outcome. Callers shape-check what they put in `args`; this only runs
 * it.
 *
 * The three failures are recognised the way `execFile` reports them: a
 * timeout by its `killed` flag, an exit by a numeric `code`, a spawn failure by
 * a string one. Output past the buffer arrives as the string code
 * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` and is filed with timeouts, not spawns:
 * git ran, and the answer was too large to hold. `maxBuffer` exists so a test
 * can reach that bound without a 64 MB repository.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  opts: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<GitRun> {
  try {
    const { stdout } = await execFile("git", [...args], {
      cwd,
      timeout: opts.timeoutMs ?? TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
      env: spawnEnv(),
    });
    return { ok: true, stdout };
  } catch (err) {
    const failed = err as { code?: unknown; killed?: boolean; stderr?: unknown };
    const stderr = typeof failed.stderr === "string" ? failed.stderr : "";
    const code =
      typeof failed.code === "number" || typeof failed.code === "string" ? failed.code : null;
    if (failed.killed === true || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { ok: false, kind: "timeout", code, stderr };
    }
    if (typeof code === "string") return { ok: false, kind: "spawn", code, stderr };
    return { ok: false, kind: "exit", code, stderr };
  }
}

/** {@link runGit} degraded to stdout-or-null: the contract every pre-placement call keeps. */
async function run(cwd: string, args: string[]): Promise<string | null> {
  const result = await runGit(cwd, args);
  return result.ok ? result.stdout : null;
}

/**
 * A placement primitive's answer. `git-timed-out` covers a walk too large to
 * finish or to buffer; `git-failed` covers everything else git refused,
 * including input rejected before it reached argv.
 */
export type GitAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; cause: "git-timed-out" | "git-failed" };

type GitUnanswered = Extract<GitAnswer<never>, { ok: false }>;

const GIT_FAILED: GitUnanswered = { ok: false, cause: "git-failed" };
const GIT_TIMED_OUT: GitUnanswered = { ok: false, cause: "git-timed-out" };

function answered<T>(value: T): GitAnswer<T> {
  return { ok: true, value };
}

function unanswered(result: Extract<GitRun, { ok: false }>): GitUnanswered {
  return result.kind === "timeout" ? GIT_TIMED_OUT : GIT_FAILED;
}

/**
 * Git's output split into lines, tolerating CRLF and dropping the trailing
 * empty line. Only for output that cannot hold a newline of its own (shas,
 * refnames, one path per call); anywhere git offers `-z`, use {@link splitNul}.
 */
function splitLines(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/* ------------------------------------------------------------------------- */
/* Git version                                                               */
/* ------------------------------------------------------------------------- */

export type GitVersion = { major: number; minor: number; patch: number; text: string };

export type GitVersionFloor = readonly [major: number, minor: number, patch: number];

/**
 * The oldest git whose `log` takes `--diff-merges=first-parent`, which every
 * Lag walk passes ({@link GitPort.firstParentHistory}). The option first
 * shipped in git 2.31.0 (its release notes: `git log` learned the
 * `--diff-merges=<style>` option); an older git dies on it as an unrecognized
 * argument. A caller checks this floor before walking and reads Lag Unknown
 * ('git-too-old') below it, rather than letting the walk fail opaquely.
 */
export const DIFF_MERGES_FLOOR: GitVersionFloor = [2, 31, 0];

/**
 * The oldest git that honours `GIT_NO_LAZY_FETCH`: 2.45.0, whose release notes
 * introduce `git --no-lazy-fetch` and whose `environment.h` first defines the
 * variable; every 2.44.x ignores it. Below the floor a blob missing from a
 * partial clone is fetched on demand, so historical *blob* reads are allowed
 * only at or above it. It gates nothing else: tree reads are gated by the
 * clone's filter on every version (ADR-0059), because the guard only stops a
 * fetch and a walk that needed one still cannot answer.
 */
export const LAZY_FETCH_GUARD_FLOOR: GitVersionFloor = [2, 45, 0];

/**
 * `git version` output as numbers. Vendor suffixes are dropped:
 * `git version 2.39.2.windows.1`, `git version 2.39.3 (Apple Git-146)` and a
 * bare `2.43.0` all parse; a missing patch level reads as 0. Null when no
 * `major.minor` leads the text.
 */
export function parseGitVersion(text: string): GitVersion | null {
  const trimmed = text.trim();
  const match = /^(?:git version\s+)?(\d+)\.(\d+)(?:\.(\d+))?/.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    text: trimmed,
  };
}

/**
 * Is `version` at or above `floor`? An unknown version is not: every floor
 * guards a behaviour CodeWiki may rely on only when it is proven present.
 */
export function gitAtLeast(version: GitVersion | null, floor: GitVersionFloor): boolean {
  if (!version) return false;
  const have = [version.major, version.minor, version.patch];
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== floor[i]) return have[i] > floor[i];
  }
  return true;
}

let versionMemo: Promise<GitVersion | null> | null = null;

/**
 * The git binary's version, read once per process: every clone this process
 * reads is read by the same binary. A failed probe is not remembered, so a
 * transient failure costs one retry rather than a process lifetime of Unknown.
 * Runs in the temp dir because the version does not depend on any repository.
 */
function readGitVersion(): Promise<GitVersion | null> {
  if (versionMemo) return versionMemo;
  const probe = runGit(tmpdir(), ["version"]).then((result) =>
    result.ok ? parseGitVersion(result.stdout) : null,
  );
  versionMemo = probe;
  void probe.then((version) => {
    if (version === null && versionMemo === probe) versionMemo = null;
  });
  return probe;
}

/** Test seam: forget the memoized git version. */
export function _resetGitVersionMemoForTests(): void {
  versionMemo = null;
}

/* ------------------------------------------------------------------------- */
/* Tracking ref                                                              */
/* ------------------------------------------------------------------------- */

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
 *   1. `refs/remotes/$CODEWIKI_TRUNK_REMOTE/<trunk>` when the variable is set.
 *      It is then the only candidate: a value that is not a remote name, or a
 *      ref this clone lacks, is a configuration error naming the variable,
 *      never a fallthrough. The variable is an explicit override, not one side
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
async function resolveTrackingRef(
  trunk: string,
  probe: {
    /** The trunk's configured upstream as `<remote>/<branch>`, null when none is configured. */
    upstream(): Promise<GitAnswer<string | null>>;
    /** Does `refs/remotes/<ref>` exist? */
    exists(ref: string): Promise<GitAnswer<boolean>>;
  },
): Promise<TrackingRefResolution> {
  const none: TrackingRefResolution = { ok: true, ref: null };
  const unknown = (cause: GitCause): TrackingRefResolution => ({
    ok: true,
    ref: null,
    unanswered: cause,
  });
  if (!isBranchName(trunk)) return none;
  const remote = process.env[TRUNK_REMOTE_ENV]?.trim();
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

/* ------------------------------------------------------------------------- */
/* Clone facts and first-parent lines                                        */
/* ------------------------------------------------------------------------- */

/** What one `rev-parse` says about a clone, plus the digest its memos key on. */
export type RepoFacts = {
  /** The absolute git common dir: the one `.git` every worktree shares. */
  commonDir: string;
  /** The work tree's top level, exactly as git prints it (forward slashes on Windows). */
  toplevel: string;
  shallow: boolean;
  /**
   * `full`, or `shallow:` plus a digest of `<commonDir>/shallow`. Every memo
   * that holds a first-parent line keys on it: `git fetch --unshallow` or
   * `--deepen` rewrites that file and lengthens every line without moving any
   * tip, so a tip-keyed memo alone would keep answering from the old boundary.
   */
  shallowKey: string;
};

/** {@link RepoFacts.shallowKey} for the given shallow-file bytes. */
function shallowKeyOf(bytes: string | Buffer): string {
  return `shallow:${createHash("sha1").update(bytes).digest("hex")}`;
}

/**
 * The digest {@link GitPort.refsDigest} answers: one `<sha> <refname>` line
 * each, in git's refname order, so the real and fake adapters agree on it.
 */
function refsDigestOf(lines: readonly string[]): string {
  return createHash("sha1").update(lines.map((line) => `${line}\n`).join("")).digest("hex");
}

/**
 * The shallow file read with fs, not git. A clone git calls shallow but whose
 * file cannot be read gets a key no memo holds, so nothing is served from a
 * boundary that was never seen.
 */
async function readShallowKey(commonDir: string): Promise<string> {
  try {
    return shallowKeyOf(await readFile(join(commonDir, "shallow")));
  } catch {
    return `shallow:unread:${randomUUID()}`;
  }
}

/**
 * The common dir, top level and shallowness in one `rev-parse`. The common
 * dir comes back relative to `cwd` (or absolute, which `resolve` keeps) and is
 * resolved here.
 *
 * Never `--path-format=absolute`: that flag arrived in git 2.31, and an older
 * rev-parse echoes an unknown dash-argument to stdout and still exits 0, so its
 * answer would be the flag's own text followed by the dir. The same echo is
 * why output that is not exactly three lines, or whose last is not
 * `true`/`false` (`--is-shallow-repository` arrived in 2.15), is refused.
 */
async function readRepoFacts(cwd: string): Promise<GitAnswer<RepoFacts>> {
  const result = await runGit(cwd, [
    "rev-parse",
    "--git-common-dir",
    "--show-toplevel",
    "--is-shallow-repository",
  ]);
  if (!result.ok) return unanswered(result);
  const lines = splitLines(result.stdout);
  if (lines.length !== 3) return GIT_FAILED;
  const [common, toplevel, shallowText] = lines;
  if (!common || !toplevel || common.startsWith("-") || toplevel.startsWith("-")) {
    return GIT_FAILED;
  }
  if (shallowText !== "true" && shallowText !== "false") return GIT_FAILED;
  const commonDir = resolve(cwd, common);
  const shallow = shallowText === "true";
  return answered({
    commonDir,
    toplevel,
    shallow,
    shallowKey: shallow ? await readShallowKey(commonDir) : "full",
  });
}

/** Where a value sits on one first-parent line. */
export type LineLookup =
  | { kind: "member"; full: string; index: number }
  | { kind: "non-member" }
  | { kind: "ambiguous" };

/**
 * One tip's first-parent line, newest first (`commits[0]` is the tip), indexed
 * for exact and prefix membership. `index` is the distance from the tip, so on
 * one line a value at `i` is contained in a commit at `j` exactly when
 * `i >= j`.
 */
export type FirstParentLine = {
  tip: string;
  commits: readonly string[];
  /**
   * A full value matches exactly; a shorter one (4 or more hex digits) by a
   * prefix unique on this line. A prefix two line commits share is
   * `ambiguous`, never a guess at either. Anything that is not hex is a
   * `non-member`.
   */
  lookup(value: string): LineLookup;
};

/** Index lowercase full shas, newest first, as a {@link FirstParentLine}. */
export function indexFirstParentLine(commits: readonly string[]): FirstParentLine {
  const position = new Map<string, number>();
  commits.forEach((sha, index) => {
    if (!position.has(sha)) position.set(sha, index);
  });
  // Built on the first prefix lookup: most values are stored full.
  let sorted: string[] | null = null;
  return {
    tip: commits[0] ?? "",
    commits,
    lookup(value) {
      const needle = value.trim().toLowerCase();
      if (!SHA_PATTERN.test(needle)) return { kind: "non-member" };
      const exact = position.get(needle);
      if (exact !== undefined) return { kind: "member", full: needle, index: exact };
      sorted ??= [...position.keys()].sort();
      let low = 0;
      let high = sorted.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (sorted[mid] < needle) low = mid + 1;
        else high = mid;
      }
      const first = sorted[low];
      if (!first?.startsWith(needle)) return { kind: "non-member" };
      if (sorted[low + 1]?.startsWith(needle)) return { kind: "ambiguous" };
      return { kind: "member", full: first, index: position.get(first)! };
    },
  };
}

/**
 * Git config keys that make a clone partial: git registers a promisor remote
 * for a true `remote.<name>.promisor`, for any `remote.<name>.partialclonefilter`
 * and for `extensions.partialclone`; git before 2.24 kept that remote's filter
 * in `core.partialclonefilter`. `--get-regexp` matches the lowercased key.
 */
const PARTIAL_CLONE_KEYS =
  String.raw`^(remote\..+\.(promisor|partialclonefilter)|extensions\.partialclone|core\.partialclonefilter)$`;

/**
 * The filter a promisor remote with none recorded contributes. It names no
 * filter anyone recognises, so a consumer reads it as it reads any
 * unrecognised one: neither trees nor blobs may be read historically.
 */
export const UNRECORDED_PARTIAL_FILTER = "unrecorded";

/** Git's boolean config reading: a key with no value is true. */
function configBool(value: string | null): boolean {
  if (value === null) return true;
  const text = value.trim().toLowerCase();
  if (text === "true" || text === "yes" || text === "on") return true;
  if (text === "false" || text === "no" || text === "off" || text === "") return false;
  const n = Number(text);
  return Number.isFinite(n) && n !== 0;
}

/** `config -z` entries: `key\nvalue\0`, or `key\0` for a key with no value. */
function configEntries(stdout: string): Array<[key: string, value: string | null]> {
  return splitNul(stdout).map((entry) => {
    const newline = entry.indexOf("\n");
    return newline < 0 ? [entry, null] : [entry.slice(0, newline), entry.slice(newline + 1)];
  });
}

/**
 * The filter of each promisor remote, sorted and without repeats; empty for a
 * full clone. The keys are listed in {@link PARTIAL_CLONE_KEYS}.
 */
function promisorFilters(entries: Array<[string, string | null]>): string[] {
  const promisors = new Set<string>();
  const filters = new Map<string, string>();
  let extensionRemote: string | null = null;
  let legacyFilter: string | null = null;
  for (const [key, value] of entries) {
    if (key === "extensions.partialclone") {
      if (value?.trim()) {
        extensionRemote = value.trim();
        promisors.add(extensionRemote);
      }
    } else if (key === "core.partialclonefilter") {
      legacyFilter = value?.trim() || null;
    } else if (key.endsWith(".promisor")) {
      const remote = key.slice("remote.".length, -".promisor".length);
      if (configBool(value)) promisors.add(remote);
    } else if (key.endsWith(".partialclonefilter")) {
      const remote = key.slice("remote.".length, -".partialclonefilter".length);
      promisors.add(remote);
      if (value?.trim()) filters.set(remote, value.trim());
    }
  }
  const found = [...promisors].map(
    (remote) =>
      filters.get(remote) ??
      (remote === extensionRemote ? legacyFilter : null) ??
      UNRECORDED_PARTIAL_FILTER,
  );
  return [...new Set(found)].sort();
}

/* ------------------------------------------------------------------------- */
/* The port                                                                  */
/* ------------------------------------------------------------------------- */

export interface GitPort {
  /** Short HEAD sha; null when `cwd` has no usable git repo. */
  headSha(cwd: string): Promise<string | null>;
  /**
   * HEAD's full sha (`rev-parse --verify HEAD`): the commit a read places
   * evidence against. An unborn HEAD fails like any other git failure.
   */
  headFullSha(cwd: string): Promise<GitAnswer<string>>;
  /** The clone-wide facts placement keys its memos on ({@link RepoFacts}). */
  repoFacts(cwd: string): Promise<GitAnswer<RepoFacts>>;
  /**
   * The top level of the work tree holding `dir`, exactly as git prints it.
   * On Windows that is a forward-slash long path, while Node may hold the same
   * directory under an 8.3 short name, so compare it with another path git
   * printed or through `realpath.native`, never as a string.
   */
  showToplevel(dir: string): Promise<GitAnswer<string>>;
  /**
   * The filter of each promisor remote (`blob:none`, `tree:0`, …), or
   * {@link UNRECORDED_PARTIAL_FILTER} for one that records none; empty for a
   * full clone. Read from config alone, so it reads no object. Unanswered when
   * `cwd` is in no repository git will open, never empty: an unknown clone
   * must not read as a full one. `inRepository` says the caller has just
   * proved the repository from the same `cwd` (with {@link repoFacts}), so
   * the proof is not spawned again.
   */
  partialCloneFilters(
    cwd: string,
    opts?: { inRepository?: boolean },
  ): Promise<GitAnswer<string[]>>;
  /**
   * Does `.gitignore` ignore `path` (relative to `cwd`)? `check-ignore -q`:
   * exit 0 is true, 1 false, anything else (128 for a path outside the
   * repository) unanswered. A directory that does not exist yet must be passed
   * with its trailing slash, or a `dir/` pattern cannot match it. Never
   * `--no-index`: a tracked path is in the repository whatever the ignore
   * rules say.
   */
  isIgnored(cwd: string, path: string): Promise<GitAnswer<boolean>>;
  /**
   * Which of `paths` (relative to `cwd`) the index holds as gitlinks
   * (mode 160000, a submodule's commit). Each path names one exact entry,
   * never the tree beneath it, so a vendored directory's files are not
   * listed only to be dropped.
   */
  gitlinksAmong(cwd: string, paths: readonly string[]): Promise<GitAnswer<string[]>>;
  /**
   * Full refname → full sha for those of `refs` that exist, from one
   * `for-each-ref`; a ref missing here is simply absent from the map. Every
   * ref must be fully qualified (`refs/heads/main`).
   */
  refTips(cwd: string, refs: readonly string[]): Promise<GitAnswer<ReadonlyMap<string, string>>>;
  /**
   * Every commit on `tip`'s first-parent line, unbounded, indexed for
   * membership. `tip` must be a full sha: placement passes the tip it read,
   * so a ref moving mid-request cannot change which line is walked.
   */
  firstParentLine(cwd: string, tip: string): Promise<GitAnswer<FirstParentLine>>;
  /**
   * `merge-base --is-ancestor`: exit 0 true, exit 1 false, anything else
   * (an unknown commit is 128) unanswered. Full shas only.
   */
  isAncestor(cwd: string, ancestor: string, descendant: string): Promise<GitAnswer<boolean>>;
  /**
   * `merge-base --all`: every best common ancestor of `a` and `b`, as full
   * shas; empty when they share no history (git's exit 1). Full shas only.
   * In a shallow clone git reads each boundary commit as a root, so there
   * the answer can miss ancestry the clone does not hold.
   */
  mergeBases(cwd: string, a: string, b: string): Promise<GitAnswer<string[]>>;
  /**
   * Every commit reachable from a local ref or a reflog (`rev-list --all
   * --reflog`): what "in clone" means (ADR-0059). A commit merely present in
   * the object store, or fetchable, is not in it.
   */
  reachableCommits(cwd: string): Promise<GitAnswer<ReadonlySet<string>>>;
  /**
   * A digest of every ref and the sha it names (`for-each-ref`), so a cache
   * whose rows depended on {@link reachableCommits} can tell, for one cheap
   * spawn, whether any ref has moved since. Reflog entries are not in it; the
   * sweep cache stamps the HEAD reflogs itself, with fs.
   */
  refsDigest(cwd: string): Promise<GitAnswer<string>>;
  /** The git binary's version, read once per process; null when unreadable. */
  gitVersion(): Promise<GitVersion | null>;
  /**
   * Repo-relative posix paths changed between `sha` and the working tree
   * (committed + staged + unstaged all count). Unanswered when git refused
   * the baseline or ran out of time, which Drift words apart (design P7).
   *
   * `--no-renames`: rename detection compares blob contents, which a blobless
   * clone would have to fetch, and a rename then lists its old path as well
   * as its new one, which is the Reference a Page most likely still cites.
   * `sha` must come from placement (`placedSha`), never a stored value.
   */
  changedFilesSince(cwd: string, sha: string): Promise<GitAnswer<Set<string>>>;
  /**
   * Repo-relative posix paths dirty against HEAD (staged + unstaged, the
   * "what did I just touch" set for drift repair); null on any git failure.
   *
   * `--no-renames`, as {@link changedFilesSince}: git's default rename
   * detection prints a staged rename as its new path alone, which hides the
   * old one twice over. `check_drift`'s dirty default would miss every Page
   * still citing the old path, and a source file moved into an in-repo wiki
   * dir would vanish from the Revalidation's clean check once that check
   * leaves the wiki's own paths out (ADR-0039, `verified_source_clean`). Both
   * sides are listed, whatever the user's `diff.renames`.
   *
   * Paths are against the repository's top level, from wherever `cwd` sits
   * in it. With `relative`, git's `--relative` instead lists only the paths
   * below `cwd`, against `cwd`: the vocabulary `ls-files` ({@link listFiles})
   * and every cited path share, so a source root below the top level
   * compares like with like (ADR-0059, clean cited paths).
   */
  dirtyFiles(cwd: string, opts?: { relative?: boolean }): Promise<string[] | null>;
  /**
   * old-path → new-path renames between `sha` and the working tree; null on
   * failure. Rename detection reads historical blobs, so callers pass only a
   * placed sha (`placedSha`), and only where the clone may read blobs without
   * a lazy fetch (`facts.history.blobs`).
   */
  renamedFilesSince(cwd: string, sha: string): Promise<Map<string, string> | null>;
  /**
   * File contents as of `sha`; null when git can't produce them. A historical
   * blob read: callers pass only a placed sha (`placedSha`), and only where
   * `facts.history.blobs` allows it.
   */
  showFileAtSha(cwd: string, sha: string, path: string): Promise<string | null>;
  /**
   * Repo file listing (posix): tracked files, plus untracked-but-not-ignored
   * ones when `untracked` is set. As `ls-files` prints them, only the files
   * below `cwd`, relative to it. Null on failure.
   */
  listFiles(cwd: string, opts?: { untracked?: boolean }): Promise<string[] | null>;
  /**
   * Tracked files with the content identity git can vouch for: path → blob
   * sha when the working tree is byte-identical to the indexed blob, null
   * when it isn't — the caller must hash the working tree itself. The index
   * sha alone is *not* an honest working-tree identity (a staged edit whose
   * working tree was reverted keeps a divergent index while `diff HEAD` stays
   * clean), so worktree-vs-index divergence and conflict stages are folded in
   * here, where both `ls-files` views join atomically. Null on any failure.
   */
  listFilesWithShas(cwd: string): Promise<Map<string, string | null> | null>;
  /**
   * The checked-out branch name; the literal `"HEAD"` when detached, null on
   * any git failure. Used to name the branch back to a caller whose write was
   * refused for being off the **Trunk** (ADR-0040).
   */
  currentBranch(cwd: string): Promise<string | null>;
  /**
   * Whether `refs/heads/<branch>` resolves locally; unanswered when git could
   * not say. Trunk resolution tells the two apart: a branch it could not
   * check might be the trunk, so a failed probe must never read as "no such
   * branch" and hand detection to the next candidate (ADR-0059).
   */
  localBranchExists(cwd: string, branch: string): Promise<GitAnswer<boolean>>;
  /**
   * The branch `refs/remotes/<remote>/HEAD` names, without the remote prefix —
   * with `origin`, the first probe when auto-detecting an undeclared Trunk.
   * Null when the ref is unset (a common state in fresh clones), points
   * outside `refs/remotes/<remote>/`, or is unusable; unanswered when git
   * could not read it, which detection must not mistake for unset.
   */
  remoteDefaultBranch(cwd: string, remote: string): Promise<GitAnswer<string | null>>;
  /**
   * The first-parent commits from `tip`, newest first, each with the files it
   * touched — the one git pass **Lag** counts against (ADR-0041).
   *
   * First-parent, not ancestry: a commit merged in from a side branch *is* an
   * ancestor of the trunk yet holds no position in the total order Lag counts
   * against, and squash-merge deletes it outright, so only that line is an
   * order a Page anchor can hold a position in (ADR-0040). `tip` is the
   * full sha the caller already read, so a commit landing between that read
   * and this walk cannot hand back a different line. `limit` bounds the walk,
   * which callers set from the oldest anchor they need to reach rather than
   * reading all history.
   *
   * `--diff-merges=first-parent` lists what each merge brought in against its
   * first parent, stated rather than left to the version's defaults; a git
   * below {@link DIFF_MERGES_FLOOR} rejects it, so the caller checks the floor
   * first. The walk reads each commit's tree, so in a treeless partial clone
   * it could answer only by fetching trees; callers skip it there on every
   * git version (ADR-0059).
   */
  firstParentHistory(
    cwd: string,
    opts: { tip: string; limit?: number },
  ): Promise<GitAnswer<TrunkCommit[]>>;
  /**
   * This clone's **Tracking ref** for `trunk`, as `<remote>/<branch>` (without
   * `refs/remotes/`), or the configuration error that prevents naming one (see
   * {@link resolveTrackingRef}). `ref` is null when the clone has none (a
   * local-only clone, never fetched) or git cannot answer, and then
   * `unanswered` says which.
   */
  trackingRef(cwd: string, trunk: string): Promise<TrackingRefResolution>;
  /**
   * When this clone last fetched `trackingRef` (`<remote>/<branch>`), epoch
   * ms: the newest `FETCH_HEAD`, in the git common dir or any linked
   * worktree's git dir, that records `branch '<branch>' of <remote's URL>` at
   * the sha the ref holds now; else the ref's newest reflog entry. Null when
   * neither exists, or no ref is given.
   *
   * Only a FETCH_HEAD naming this ref counts, because git rewrites the file
   * on every fetch, including a narrow one, one of another remote, and one
   * that failed; its bare mtime would date the ref as just fetched while it
   * stayed stale.
   *
   * The common dir, not `--git-path FETCH_HEAD`: a clone's remote-tracking
   * refs are shared by all its worktrees, but git writes `FETCH_HEAD` per
   * worktree, so from a linked worktree the git-path names only the fetches
   * run there and misses every fetch run from the main checkout.
   *
   * Linked worktrees count here and never in {@link fetchedSince}. This
   * answer only labels the Trunk basis ("as of fetch …"), where any fetch
   * that moved the shared ref dates it truthfully. A Missing-evidence
   * confirmation is authority, not a label: ADR-0059:88 and the user's
   * decision of 2026-09-25 validate it against the common dir's FETCH_HEAD
   * alone.
   */
  lastFetchAt(cwd: string, trackingRef?: string | null): Promise<number | null>;
  /**
   * Whether the main checkout fetched `trackingRef` (`<remote>/<branch>`) at
   * `atSha`, at or after `sinceMs`, epoch ms: the one proof a
   * **Missing-evidence confirmation** accepts (ADR-0059:88). It reads exactly
   * one file, `<git-common-dir>/FETCH_HEAD`, and an entry counts only when it
   * names `branch '<branch>' of <the remote's fetch URL>` at `atSha`, in a
   * file whose mtime is at or after `sinceMs`, while
   * `refs/remotes/<trackingRef>` still holds `atSha`.
   *
   * `atSha` is the tip the caller's placement judged the values against,
   * never the ref as it stands when this runs. A fetch landing between that
   * placement and this check (an IDE's autofetch, or the human's own fetch
   * racing the confirmation) records the ref's new sha, which the ref then
   * holds too, so a check against the ref alone would vouch for an absence
   * that very fetch may have ended. Bound to the tip placement read, the proof
   * describes the values placement judged, or nothing.
   *
   * Never a linked worktree's FETCH_HEAD, by the user's decision of
   * 2026-09-25: a fetch run there moves the shared refs but proves nothing a
   * confirmation may rest on, so every instruction to fetch before confirming
   * names the main checkout ({@link mainCheckoutOf}). No reflog fallback
   * either: a push moves the ref and logs it without fetching anything. The
   * sha match narrows ADR-0059's text: an entry at another sha means the ref
   * moved since, so the file does not describe the value placement read.
   *
   * False for a ref that does not exist or no longer holds `atSha`, a remote
   * git does not know, or no FETCH_HEAD; unanswered only when git or the file
   * could not be read.
   */
  fetchedSince(
    cwd: string,
    trackingRef: string,
    sinceMs: number,
    opts: { atSha: string },
  ): Promise<GitAnswer<boolean>>;
  /**
   * Local `refs/heads/<branch>` against this clone's {@link trackingRef},
   * counted along each side's first-parent line — the same line Lag counts
   * on, so the numbers speak its units — and labelled with the ref it read
   * and when this clone last fetched.
   *
   * An annotation, never an input: CodeWiki does not fetch (ADR-0040), so the
   * tracking ref is exactly as the last `git fetch` left it. Null when there is
   * no tracking ref, its resolution is a configuration error, or git cannot
   * answer.
   *
   * `localSha` and `trackingSha` pin each side to a tip the caller already
   * read. Unpinned, a side is resolved again at call time, and a commit, pull
   * or fetch landing in between would describe a different commit from the
   * one the Lag figures name (the second-probe hazard `WikiLagMeasurement`
   * avoids). A pin must be a full sha, as the tip read from placement's facts
   * is: an abbreviation would be resolved against the whole object store,
   * reachable or not ({@link isFullSha}), so one answers null rather than
   * reaching argv.
   * The Tracking ref and the fetch time are read through the port the call
   * was made on, so a substituted `lastFetchAt` answers here too.
   */
  compareWithTrackingRef(
    cwd: string,
    branch: string,
    opts?: { localSha?: string; trackingSha?: string },
  ): Promise<TrackingRefComparison | null>;
}

/**
 * Local trunk vs its **Tracking ref**, as of the last fetch. Two one-sided
 * counts rather than one signed delta, because a diverged clone has both.
 */
export type TrackingRefComparison = {
  /** The tracking ref compared against, without `refs/remotes/`: `upstream/main`. */
  trackingRef: string;
  /** First-parent commits on the tracking ref that the local branch lacks. */
  trackingOnly: number;
  /** First-parent commits on the local branch that the tracking ref lacks. */
  localOnly: number;
  /** When this clone last fetched, epoch ms ({@link GitPort.lastFetchAt}); null = unknown. */
  fetchedAt: number | null;
};

/** Is every {@link GitPort.compareWithTrackingRef} pin given a full sha? An absent pin is. */
function pinsAreFull(...pins: (string | undefined)[]): boolean {
  return pins.every((pin) => pin === undefined || isFullSha(pin));
}

/** One first-parent Trunk commit: its identity, when it landed, what it touched. */
export type TrunkCommit = {
  /** Full 40-char sha. Page anchors are short, so callers match by prefix. */
  sha: string;
  /** Commit timestamp, epoch milliseconds. */
  committedAt: number;
  /** Repo-relative posix paths this commit touched. */
  files: string[];
};

/**
 * Newline-separated paths. Only for output produced under
 * {@link RAW_PATHS}; anywhere git offers `-z`, use {@link splitNul} instead.
 */
function splitPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map(toPosixPath);
}

/** NUL-separated records from a `-z` listing, in order, empties dropped. */
function splitNul(stdout: string): string[] {
  return stdout.split("\u0000").filter(Boolean);
}

/**
 * Git's default `core.quotePath=true` prints any path with a byte ≥ 0x80 as an
 * octal-escaped, double-quoted C string (`"src/\344\270\255..."`). Such a
 * string never equals the frontmatter path a Page cites, so a Reference into a
 * Chinese-named file would read "unchanged" forever and Lag would never see
 * its commits. Every path listing therefore either asks for `-z` (raw bytes,
 * NUL-terminated — the preferred form) or, where `-z` reshapes the output
 * beyond what a stable parser can rely on (`log --name-only`), disables the
 * quoting with this config override placed *before* the subcommand. Paths
 * holding `"`, `\` or control bytes are still quoted under the override — a
 * limitation shared with every consumer, accepted for names git itself calls
 * unusual.
 */
const RAW_PATHS = ["-c", "core.quotePath=false"];

/**
 * A pathspec for the index entry at `path` that cannot select the tree beneath
 * it. A plain or literal pathspec names a directory prefix too, so `ls-files`
 * on a vendored directory lists every file in it, the whole of an embedded
 * repository's tree, only to keep one entry. Under `:(glob)`, `*` never
 * crosses a `/`, so `<path>*` reaches the entry and same-level siblings
 * sharing its prefix, never below; the caller keeps exact names. Every glob
 * character in the name is matched through a one-character class (`[[]`,
 * `[*]`), not a backslash, because Git for Windows reads a backslash in a
 * pathspec as a directory separator.
 */
export function entryPathspec(path: string): string {
  // Inside a class a backslash still escapes, so it is itself escaped there.
  return `:(glob)${path.replace(/[*?[\]\\]/g, (ch) => (ch === "\\" ? "[\\\\]" : `[${ch}]`))}*`;
}

/** Lowercase full shas, one per line; null when a line is anything else. */
function parseShaLines(stdout: string): string[] | null {
  const shas: string[] = [];
  for (const line of splitLines(stdout)) {
    const sha = line.trim().toLowerCase();
    if (!isFullSha(sha)) return null;
    shas.push(sha);
  }
  return shas;
}

/**
 * Git's `transport_anonymize_url`: the user-info of a `scheme://user@host/…`
 * or `user@host:path` URL is dropped before git records the URL anywhere, so a
 * token in `remote.<name>.url` never reaches FETCH_HEAD. Local paths, which
 * may hold an `@`, are left alone.
 */
function anonymizeUrl(url: string): string {
  const at = url.indexOf("@");
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  const local =
    colon < 0 || (slash >= 0 && slash < colon) || /^[A-Za-z]:[\\/]/.test(url);
  if (at < 0 || local) return url;
  const rest = url.slice(at + 1);
  const scheme = url.indexOf("://");
  if (scheme < 0) return rest.includes(":") ? rest : url;
  if (!/^[A-Za-z0-9+.-]+$/.test(url.slice(0, scheme))) return url;
  const pathStart = url.indexOf("/", scheme + 3);
  if (pathStart >= 0 && pathStart < at) return url;
  return url.slice(0, scheme + 3) + rest;
}

/**
 * The URL `git fetch` writes into FETCH_HEAD for a remote whose URL is `url`:
 * anonymized, then trailing slashes and one `.git` suffix stripped, exactly as
 * `store_updated_refs` shortens it.
 */
export function fetchHeadUrl(url: string): string {
  const anonymous = anonymizeUrl(url.trim());
  let end = anonymous.length;
  while (end > 0 && anonymous[end - 1] === "/") end -= 1;
  const last = end - 1;
  if (last > 4 && anonymous.slice(last - 3, last + 1) === ".git") end = last - 3;
  return anonymous.slice(0, end);
}

/** What a FETCH_HEAD line must name to date a fetch of one Tracking ref. */
type TrackedFetch = {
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
function recordsTrackedFetch(content: string, want: TrackedFetch): boolean {
  const note = `branch '${want.branch}' of ${want.url}`;
  return content.split(/\r?\n/).some((line) => {
    const [sha, , ...rest] = line.split("\t");
    return sha?.toLowerCase() === want.sha && rest.join("\t") === note;
  });
}

/**
 * The newest FETCH_HEAD across a clone that records a fetch of the Tracking
 * ref ({@link recordsTrackedFetch}): the main checkout's in the common dir,
 * and each linked worktree's under `worktrees/<name>/`. Git writes the file
 * in the git dir of whichever worktree ran the fetch, while the refs that
 * fetch moved are shared, so any of them can date the ref every worktree
 * reads.
 *
 * Only a qualifying file counts because git rewrites FETCH_HEAD on every
 * fetch: a narrow `git fetch origin feature`, a fetch of another remote, and
 * even a failed fetch (which leaves it empty) all give it a fresh mtime while
 * the Tracking ref stays exactly as stale as it was.
 *
 * The linked worktrees are scanned because this only dates the basis label.
 * {@link GitPort.fetchedSince}, which validates a Missing-evidence
 * confirmation, reads the common dir's file alone (ADR-0059:88; the user's
 * decision of 2026-09-25).
 */
async function newestTrackedFetch(
  commonDir: string,
  want: TrackedFetch,
): Promise<number | null> {
  const linked = await readdir(join(commonDir, "worktrees")).catch(() => [] as string[]);
  const candidates = [
    join(commonDir, "FETCH_HEAD"),
    ...linked.map((name) => join(commonDir, "worktrees", name, "FETCH_HEAD")),
  ];
  const times = await Promise.all(
    candidates.map(async (path) => {
      try {
        const [info, content] = await Promise.all([stat(path), readFile(path, "utf8")]);
        return info.isFile() && recordsTrackedFetch(content, want) ? info.mtimeMs : null;
      } catch {
        return null;
      }
    }),
  );
  const known = times.filter((time): time is number => time !== null);
  return known.length > 0 ? Math.max(...known) : null;
}

/**
 * What a FETCH_HEAD entry must name to record a fetch of `trackingRef` as it
 * stands now, and the common dir that holds the clone's FETCH_HEADs: the one
 * preamble {@link GitPort.lastFetchAt} and {@link GitPort.fetchedSince}
 * share, so what counts as "a fetch of this ref" cannot drift between the
 * label and the confirmation.
 *
 * `<remote>/<branch>` splits at the first slash: a remote name holds none
 * (REMOTE_PATTERN), a branch may. Null when nothing could name the ref: it
 * does not split, git knows no such remote, or the ref does not exist.
 * Unanswered when git could not say.
 */
async function trackedFetchOf(
  cwd: string,
  trackingRef: string,
): Promise<GitAnswer<{ commonDir: string; want: TrackedFetch } | null>> {
  if (!isBranchName(trackingRef)) return answered(null);
  const slash = trackingRef.indexOf("/");
  const remote = trackingRef.slice(0, Math.max(0, slash));
  const branch = trackingRef.slice(slash + 1);
  if (!REMOTE_PATTERN.test(remote)) return answered(null);
  const [facts, url, sha] = await Promise.all([
    readRepoFacts(cwd),
    // `get-url`, not `config remote.<name>.url`: it applies `insteadOf`
    // rewriting, and the rewritten URL is the one a fetch records.
    runGit(cwd, ["remote", "get-url", remote]),
    runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${trackingRef}`]),
  ]);
  if (!facts.ok) return facts;
  for (const result of [url, sha]) {
    if (!result.ok && result.kind === "timeout") return GIT_TIMED_OUT;
  }
  // An unknown remote exits 2 and a missing ref 1; the repository itself was
  // just read, so either means nothing can record a fetch of this ref.
  if (!url.ok || !sha.ok) return answered(null);
  const remoteUrl = splitLines(url.stdout)[0]?.trim();
  const refSha = sha.stdout.trim().toLowerCase();
  if (!remoteUrl || !isFullSha(refSha)) return answered(null);
  return answered({
    commonDir: facts.value.commonDir,
    want: { branch, url: fetchHeadUrl(remoteUrl), sha: refSha },
  });
}

/**
 * The main checkout of a clone whose git common dir is `commonDir`: the
 * directory holding it when it is named `.git` (case-folded where the
 * filesystem folds case), else null. Null covers a bare repository with
 * linked worktrees and a separate git dir (a submodule's `modules/<name>`,
 * `clone --separate-git-dir`), which have no main checkout to fetch in; a
 * caller then words the fetch as `git --git-dir=<commonDir> fetch <remote>`.
 *
 * Pure. Parsed with the win32 rules, which accept either separator, so a
 * posix and a Windows spelling read alike wherever this runs.
 */
export function mainCheckoutOf(commonDir: string): string | null {
  const trimmed = commonDir.replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const name = win32.basename(trimmed);
  const folds = process.platform === "win32" || process.platform === "darwin";
  if ((folds ? name.toLowerCase() : name) !== ".git") return null;
  const parent = win32.dirname(trimmed);
  return parent === trimmed || parent === "." ? null : parent;
}

/** The real adapter: spawns `git` in the target codebase. */
export const systemGit: GitPort = {
  async headSha(cwd) {
    const out = await run(cwd, ["rev-parse", "--short", "HEAD"]);
    return out?.trim() || null;
  },

  async headFullSha(cwd) {
    const result = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (!result.ok) return unanswered(result);
    const sha = result.stdout.trim().toLowerCase();
    return isFullSha(sha) ? answered(sha) : GIT_FAILED;
  },

  async repoFacts(cwd) {
    return readRepoFacts(cwd);
  },

  async showToplevel(dir) {
    const result = await runGit(dir, ["rev-parse", "--show-toplevel"]);
    if (!result.ok) return unanswered(result);
    const lines = splitLines(result.stdout);
    return lines.length === 1 && lines[0] && !lines[0].startsWith("-")
      ? answered(lines[0])
      : GIT_FAILED;
  },

  async partialCloneFilters(cwd, opts = {}) {
    // `config` finds no repository without failing: outside one, or in one
    // git refuses for dubious ownership, it reads global and system config
    // alone and exits 1 or 0 as those match. Read that way, "no repository"
    // would answer "full clone" and open historical reads it gates, so the
    // repository is proved by a `rev-parse` run alongside, unless the caller
    // has just proved it.
    const [repository, result] = await Promise.all([
      opts.inRepository ? null : runGit(cwd, ["rev-parse", "--git-dir"]),
      runGit(cwd, ["config", "-z", "--get-regexp", PARTIAL_CLONE_KEYS]),
    ]);
    if (repository && !repository.ok) return unanswered(repository);
    // Exit 1 is config's "no key matched": a full clone.
    if (!result.ok) {
      return result.kind === "exit" && result.code === 1 ? answered([]) : unanswered(result);
    }
    return answered(promisorFilters(configEntries(result.stdout)));
  },

  async isIgnored(cwd, path) {
    if (!path || path.includes("\u0000")) return GIT_FAILED;
    const result = await runGit(cwd, ["check-ignore", "-q", "--", path]);
    if (result.ok) return answered(true);
    if (result.kind === "exit" && result.code === 1) return answered(false);
    return unanswered(result);
  },

  async gitlinksAmong(cwd, paths) {
    const wanted = new Set(paths.filter((path) => path && !path.includes("\u0000")));
    if (wanted.size === 0) return answered([]);
    // One pathspec per path that matches the entry itself and never the tree
    // beneath it (entryPathspec). `--no-literal-pathspecs` overrides a
    // GIT_LITERAL_PATHSPECS the user exported, which would read the magic
    // as part of a file name and so find nothing.
    const result = await runGit(cwd, [
      "--no-literal-pathspecs",
      "ls-files",
      "-s",
      "-z",
      "--",
      ...[...wanted].map(entryPathspec),
    ]);
    if (!result.ok) return unanswered(result);
    const gitlinks = new Set<string>();
    for (const record of splitNul(result.stdout)) {
      const m = /^(\d+) [0-9a-f]+ \d+\t([\s\S]+)$/.exec(record);
      if (m && m[1] === "160000" && wanted.has(m[2])) gitlinks.add(m[2]);
    }
    return answered([...gitlinks].sort());
  },

  async refTips(cwd, refs) {
    if (!refs.every(isFullRefname)) return GIT_FAILED;
    const wanted = new Set(refs);
    if (wanted.size === 0) return answered(new Map());
    const result = await runGit(cwd, [
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      ...wanted,
    ]);
    if (!result.ok) return unanswered(result);
    // A pattern also matches refs beneath it (`refs/heads/main` matches
    // `refs/heads/main/x`), so only exact names are kept.
    const tips = new Map<string, string>();
    for (const line of splitLines(result.stdout)) {
      const space = line.indexOf(" ");
      const sha = line.slice(0, space).toLowerCase();
      const ref = line.slice(space + 1);
      if (space > 0 && wanted.has(ref) && isFullSha(sha)) tips.set(ref, sha);
    }
    return answered(tips);
  },

  async firstParentLine(cwd, tip) {
    if (!isFullSha(tip)) return GIT_FAILED;
    const result = await runHistoryGit(cwd, ["rev-list", "--first-parent", tip, "--"]);
    if (!result.ok) return unanswered(result);
    const commits = parseShaLines(result.stdout);
    return commits ? answered(indexFirstParentLine(commits)) : GIT_FAILED;
  },

  async isAncestor(cwd, ancestor, descendant) {
    if (!isFullSha(ancestor) || !isFullSha(descendant)) return GIT_FAILED;
    const result = await runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    if (result.ok) return answered(true);
    if (result.kind === "exit" && result.code === 1) return answered(false);
    return unanswered(result);
  },

  async mergeBases(cwd, a, b) {
    if (!isFullSha(a) || !isFullSha(b)) return GIT_FAILED;
    const result = await runGit(cwd, ["merge-base", "--all", a, b]);
    if (!result.ok) {
      // Exit 1, silently, is "no common ancestor"; a bad object is 128.
      return result.kind === "exit" && result.code === 1 && result.stderr.trim() === ""
        ? answered([])
        : unanswered(result);
    }
    const bases = parseShaLines(result.stdout);
    return bases ? answered(bases) : GIT_FAILED;
  },

  async reachableCommits(cwd) {
    const result = await runHistoryGit(cwd, ["rev-list", "--all", "--reflog"]);
    if (!result.ok) return unanswered(result);
    const commits = parseShaLines(result.stdout);
    return commits ? answered(new Set(commits)) : GIT_FAILED;
  },

  async refsDigest(cwd) {
    const result = await runGit(cwd, ["for-each-ref", "--format=%(objectname) %(refname)"]);
    if (!result.ok) return unanswered(result);
    return answered(refsDigestOf(splitLines(result.stdout)));
  },

  async gitVersion() {
    return readGitVersion();
  },

  async changedFilesSince(cwd, sha) {
    if (!isSha(sha)) return GIT_FAILED;
    const result = await runHistoryGit(cwd, ["diff", "--name-only", "-z", "--no-renames", sha]);
    if (!result.ok) return unanswered(result);
    return answered(new Set(splitNul(result.stdout).map(toPosixPath)));
  },

  async dirtyFiles(cwd, opts) {
    const out = await run(cwd, [
      "diff",
      ...(opts?.relative ? ["--relative"] : []),
      "--name-only",
      "-z",
      "--no-renames",
      "HEAD",
    ]);
    return out === null ? null : splitNul(out).map(toPosixPath);
  },

  async renamedFilesSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const renamed = await runHistoryGit(cwd, [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      sha,
    ]);
    if (!renamed.ok) return null;
    const out = renamed.stdout;
    // Under `-z` the status and each path are separate NUL-terminated records:
    // `M\0path\0` for one-path statuses, `R<score>\0old\0new\0` for renames
    // (and `C` copies), so the stream is walked by status rather than by line.
    const map = new Map<string, string>();
    const records = splitNul(out);
    for (let i = 0; i < records.length; ) {
      const status = records[i];
      const twoPaths = /^[RC]\d*$/.test(status);
      if (/^R\d*$/.test(status) && records[i + 1] && records[i + 2]) {
        map.set(toPosixPath(records[i + 1]), toPosixPath(records[i + 2]));
      }
      i += twoPaths ? 3 : 2;
    }
    return map;
  },

  async showFileAtSha(cwd, sha, path) {
    if (!isSha(sha)) return null;
    const blob = await runHistoryGit(cwd, ["show", `${sha}:${toPosixPath(path)}`]);
    return blob.ok ? blob.stdout : null;
  },

  async listFiles(cwd, opts) {
    const args = opts?.untracked
      ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
      : ["ls-files", "-z"];
    const out = await run(cwd, args);
    return out === null ? null : splitNul(out).map(toPosixPath);
  },

  async listFilesWithShas(cwd) {
    const [staged, modified] = await Promise.all([
      run(cwd, ["ls-files", "-s", "-z"]),
      // Worktree-vs-index divergence (unstaged edits and deletions): these
      // paths get a null sha so callers digest the working tree instead of
      // trusting an index blob the file no longer matches.
      run(cwd, ["ls-files", "-m", "-z"]),
    ]);
    if (staged === null || modified === null) return null;
    const divergent = new Set(splitNul(modified).map(toPosixPath));
    const map = new Map<string, string | null>();
    for (const raw of splitNul(staged)) {
      const m = /^\d+ ([0-9a-f]+) (\d+)\t([\s\S]+)$/.exec(raw);
      if (!m) continue;
      const path = toPosixPath(m[3]);
      // Conflict stages (stage ≠ 0) carry several candidate blobs — none of
      // them is the working tree, so no sha is vouched for.
      if (m[2] !== "0" || divergent.has(path)) map.set(path, null);
      else if (!map.has(path)) map.set(path, m[1]);
    }
    return map;
  },

  async currentBranch(cwd) {
    const out = await run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return out?.trim() || null;
  },

  async localBranchExists(cwd, branch) {
    if (!isBranchName(branch)) return answered(false);
    // `--verify --quiet` exits 1, silently, for a ref that is not there; 128
    // (no repository, dubious ownership) and a timeout are git failing.
    const result = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (result.ok) return answered(result.stdout.trim() !== "");
    if (result.kind === "exit" && result.code === 1) return answered(false);
    return unanswered(result);
  },

  async firstParentHistory(cwd, opts) {
    if (!isFullSha(opts.tip)) return GIT_FAILED;
    // NUL between records and US between the two header fields, so neither can
    // collide with a path. `-z` is deliberately *not* used here: it would make
    // git terminate its own format output and every filename with NUL too,
    // colliding with the record separator; RAW_PATHS keeps the shape and only
    // lifts the quoting that would otherwise mangle non-ASCII names.
    const args = [
      ...RAW_PATHS,
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--name-only",
      "--no-renames",
      "--format=%x00%H%x1f%ct",
      ...(opts.limit ? [`--max-count=${Math.max(1, Math.floor(opts.limit))}`] : []),
      opts.tip,
      "--",
    ];
    const result = await runHistoryGit(cwd, args);
    if (!result.ok) return unanswered(result);
    const commits: TrunkCommit[] = [];
    for (const record of result.stdout.split("\u0000")) {
      if (!record.trim()) continue;
      const [header, ...rest] = record.split(/\r?\n/);
      const [sha, seconds] = header.split("\u001f");
      if (!sha) continue;
      const at = Number.parseInt(seconds ?? "", 10);
      commits.push({
        sha: sha.trim(),
        committedAt: Number.isFinite(at) ? at * 1000 : 0,
        files: splitPaths(rest.join("\n")),
      });
    }
    return answered(commits);
  },

  async trackingRef(cwd, trunk) {
    return resolveTrackingRef(trunk, {
      async upstream() {
        // `%(upstream)` prints the configured ref even before its first fetch,
        // and a local branch (`refs/heads/…`) when the upstream remote is `.`;
        // only a remote-tracking ref is a Tracking ref, and `exists` checks
        // the rest. A trunk with no local branch prints nothing and exits 0.
        const result = await runGit(cwd, [
          "for-each-ref",
          "--format=%(upstream)",
          `refs/heads/${trunk}`,
        ]);
        if (!result.ok) return unanswered(result);
        const ref = result.stdout.trim();
        return answered(
          ref.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : null,
        );
      },
      async exists(ref) {
        // `--verify --quiet` exits 1, silently, for a ref that is not there;
        // 128 (no repository, dubious ownership) and a timeout are git failing.
        const result = await runGit(cwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/${ref}`,
        ]);
        if (result.ok) return answered(result.stdout.trim() !== "");
        if (result.kind === "exit" && result.code === 1) return answered(false);
        return unanswered(result);
      },
    });
  },

  async lastFetchAt(cwd, trackingRef) {
    if (!trackingRef || !isBranchName(trackingRef)) return null;
    // A ref this cannot split, a remote git does not know, or git failing
    // skips straight to the reflog.
    const tracked = await trackedFetchOf(cwd, trackingRef);
    if (tracked.ok && tracked.value) {
      const fetchedAt = await newestTrackedFetch(tracked.value.commonDir, tracked.value.want);
      if (fetchedAt !== null) return fetchedAt;
    }
    // No FETCH_HEAD records a fetch of this ref at its current value (fetched
    // only by clone, pruned, or overwritten by a later fetch of something
    // else): the last time a fetch or push moved the ref is the next best
    // witness. It moves only on a successful update, so it can understate how
    // recently the ref was confirmed, never overstate it. `%gD` under
    // `--date=unix` prints `<ref>@{<seconds>}`.
    const out = await run(cwd, [
      "log",
      "--walk-reflogs",
      "--max-count=1",
      "--date=unix",
      "--format=%gD",
      `refs/remotes/${trackingRef}`,
      "--",
    ]);
    const seconds = /@\{(\d+)\}\s*$/.exec(out ?? "")?.[1];
    return seconds ? Number.parseInt(seconds, 10) * 1000 : null;
  },

  async fetchedSince(cwd, trackingRef, sinceMs, { atSha }) {
    const judged = atSha.trim().toLowerCase();
    if (!isFullSha(judged)) return answered(false);
    const tracked = await trackedFetchOf(cwd, trackingRef);
    if (!tracked.ok) return tracked;
    // The ref has moved off the tip placement judged: whatever FETCH_HEAD
    // records now describes other values (see the interface). With the ref
    // still there, `want.sha` is `judged`, so the entry must record it too.
    if (!tracked.value || tracked.value.want.sha !== judged) return answered(false);
    // The common dir's file and no other: a linked worktree's FETCH_HEAD
    // never validates a confirmation (see the interface).
    const path = join(tracked.value.commonDir, "FETCH_HEAD");
    try {
      const [info, content] = await Promise.all([stat(path), readFile(path, "utf8")]);
      return answered(
        info.isFile() &&
          info.mtimeMs >= sinceMs &&
          recordsTrackedFetch(content, tracked.value.want),
      );
    } catch (error) {
      // No FETCH_HEAD is an answer: the main checkout never fetched. Any
      // other read failure (a lock on Windows, a permission) is not one.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? answered(false) : GIT_FAILED;
    }
  },

  async compareWithTrackingRef(cwd, branch, opts) {
    if (!isBranchName(branch)) return null;
    const { localSha, trackingSha } = opts ?? {};
    if (!pinsAreFull(localSha, trackingSha)) return null;
    const port: GitPort = this ?? systemGit;
    const resolution = await port.trackingRef(cwd, branch);
    const tracking = resolution.ok ? resolution.ref : null;
    if (!tracking) return null;
    const local = localSha ?? `refs/heads/${branch}`;
    const remote = trackingSha ?? `refs/remotes/${tracking}`;
    // `--first-parent` walks only the included tip's first-parent line (Lag's
    // units: a merged PR is one commit); the excluded side is subtracted by
    // full reachability, git's default, so nothing both refs already hold ever
    // counts. The trailing `--` makes a missing ref an "unknown revision"
    // failure (null) instead of being retried as a path.
    const count = async (range: string): Promise<number | null> => {
      const out = await run(cwd, ["rev-list", "--first-parent", "--count", range, "--"]);
      const n = Number.parseInt(out?.trim() ?? "", 10);
      return Number.isInteger(n) && n >= 0 ? n : null;
    };
    const [trackingOnly, localOnly, fetchedAt] = await Promise.all([
      count(`${local}..${remote}`),
      count(`${remote}..${local}`),
      port.lastFetchAt(cwd, tracking),
    ]);
    if (trackingOnly === null || localOnly === null) return null;
    return { trackingRef: tracking, trackingOnly, localOnly, fetchedAt };
  },

  async remoteDefaultBranch(cwd, remote) {
    if (!REMOTE_PATTERN.test(remote)) return answered(null);
    // `for-each-ref`, not `symbolic-ref`: an unset `<remote>/HEAD` prints
    // nothing and exits 0, so only git failing exits non-zero, where
    // `symbolic-ref` exits 128 for an unset ref and for no repository alike.
    // A pattern also matches refs beneath it, so only the exact name counts.
    const own = `refs/remotes/${remote}/HEAD`;
    const result = await runGit(cwd, ["for-each-ref", "--format=%(refname) %(symref)", own]);
    if (!result.ok) return unanswered(result);
    const prefix = `refs/remotes/${remote}/`;
    for (const line of splitLines(result.stdout)) {
      const space = line.indexOf(" ");
      if (space <= 0 || line.slice(0, space) !== own) continue;
      const target = line.slice(space + 1).trim();
      if (!target.startsWith(prefix)) return answered(null);
      const branch = target.slice(prefix.length);
      return answered(isBranchName(branch) ? branch : null);
    }
    return answered(null);
  },
};

/* ------------------------------------------------------------------------- */
/* The fake                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Fixture for {@link createFakeGit}. Every field defaults to the "no usable
 * git" answer (null), so a fake models exactly what the test declares.
 */
export type FakeGitFixture = {
  headSha?: string;
  /** Paths changed since any sha. Omit ⇒ no baseline (`git-failed`). */
  changedFiles?: string[];
  /** Paths dirty against HEAD. Omit ⇒ no usable git (null). */
  dirtyFiles?: string[];
  /** old-path → new-path renames. */
  renames?: Record<string, string>;
  /** `"<sha>:<path>"` → file contents for showFileAtSha. */
  filesAtSha?: Record<string, string>;
  /** Tracked file listing; also returned for `untracked` listings. */
  files?: string[];
  /** Untracked, non-ignored files returned only for `listFiles({ untracked: true })`. */
  untrackedFiles?: string[];
  /**
   * path → vouched blob sha, or null where the working tree diverges from the
   * index. Omit ⇒ no usable git (null).
   */
  fileShas?: Record<string, string | null>;
  /**
   * First-parent Trunk history, newest first — the Lag fixture (ADR-0041).
   * Omit ⇒ no usable history (null), like every other unset git answer. It
   * also names the trunk's tip: without a {@link graph}, `refTips` answers
   * `refs/heads/<trunk>` with its first commit and nothing else, and
   * `firstParentHistory` answers from that tip alone.
   */
  trunkHistory?: TrunkCommit[];
  /**
   * Branch topology: the trunk's name, the checked-out branch, the remote
   * refs, `<remote>/HEAD` and the fetch time (ADR-0040, ADR-0059).
   *
   * Omit it and a fixture that declares a `headSha` models the ordinary repo,
   * checked out on `main`, which is what the tests that merely need *a* git
   * repo mean. That default is scoped to this one field: without a `headSha`
   * there is still no usable git at all, and every branch answer stays null.
   * Set it to model a feature branch, a detached HEAD, a differently-named
   * trunk, or a missing ref.
   *
   * No flat fixture can stamp: the stamp check (I2) places HEAD's full sha on
   * a first-parent line, which only a {@link graph} describes. A test that
   * writes a Page models its history with `stampingGit` (`src/test`).
   */
  trunk?: FakeTrunkFixture;
  /**
   * A commit graph every history answer is derived from, so the placement
   * primitives, the Lag walk and the Tracking-ref comparison agree by
   * construction (ADR-0059). With one, the fixture declares a repository
   * whether or not it sets `headSha`, and the graph outranks `headSha`,
   * `trunkHistory` and the trunk fixture's `branches`, `remoteRefs`,
   * `upstream` and `tracking`; the trunk fixture still names the trunk, the
   * checked-out branch, `origin/HEAD` and the fetch time, and the flat fields
   * still answer what a graph does not describe (diffs, listings, contents).
   *
   * Without one, every placement primitive cannot answer, so the existing
   * fixtures model exactly what they did before placement existed.
   */
  graph?: FakeCommitGraph;
};

export type FakeTrunkFixture = {
  /** Trunk branch name. Default `"main"`. */
  name?: string;
  /** Local branches that exist. Default: just the trunk. */
  branches?: string[];
  /** What `refs/remotes/origin/HEAD` names. Default: the trunk; null = unset. */
  originDefault?: string | null;
  /**
   * What `refs/remotes/<remote>/HEAD` names for remotes other than origin,
   * which `originDefault` covers. Default none: unset for every other remote.
   */
  remoteDefaults?: Record<string, string | null>;
  /** Checked-out branch. Default: the trunk. `"HEAD"` models a detached one. */
  branch?: string;
  /**
   * Remote-tracking refs this clone holds, as `<remote>/<branch>`. Default
   * none: no tracking ref, so a test that declares none gets no annotation.
   */
  remoteRefs?: string[];
  /** The trunk's configured upstream, as `<remote>/<branch>`. Default none. */
  upstream?: string | null;
  /**
   * The trunk against whichever tracking ref resolves, as of the last fetch.
   * Default 0/0: a resolved tracking ref that matches.
   */
  tracking?: Pick<TrackingRefComparison, "trackingOnly" | "localOnly">;
  /** When this clone last fetched, epoch ms. Default null: never recorded. */
  fetchedAt?: number | null;
};

/** One commit in a {@link FakeCommitGraph}. */
export type FakeGraphCommit = {
  /** Full sha. */
  sha: string;
  /** Full shas, first parent first. Default none: a root commit. */
  parents?: string[];
  /** Commit time, epoch ms. Default 0. */
  committedAt?: number;
  /** Paths this commit touched against its first parent. Default none. */
  files?: string[];
};

/**
 * A clone's history as a graph. Every field is read at call time, so a test
 * can move a ref or deepen the shallow boundary in place and the next call
 * sees it, as the next git spawn would.
 */
export type FakeCommitGraph = {
  /**
   * Every commit object the clone holds. One that no ref, HEAD or reflog
   * reaches models a present-but-unreachable object, which is not in the
   * clone as placement means it. Every parent a commit names must be here
   * too, unless the commit is on the `shallow` boundary; the fake
   * refuses a graph that breaks this rather than guess at a line.
   */
  commits: FakeGraphCommit[];
  /** Full refname → full sha: `refs/heads/main`, `refs/remotes/origin/main`. */
  refs: Record<string, string>;
  /** The full sha HEAD resolves to; null models an unborn HEAD. */
  head: string | null;
  /** Commits only a reflog still names; reachable, with their ancestors. */
  reflogOnly?: string[];
  /** A shallow clone: git reads each boundary commit as parentless. */
  shallow?: { boundary: string[] };
  /** What `partialCloneFilters` answers. Default none: a full clone. */
  partialFilters?: string[];
  /** `git version` output, e.g. `"2.45.0"`. Default: unreadable (null). */
  gitVersion?: string;
  /** The trunk's configured upstream, as `<remote>/<branch>`. Default none. */
  upstream?: string | null;
  /**
   * Methods that time out: a {@link GitAnswer} method answers
   * `git-timed-out`, any other its "no usable git" answer.
   */
  timeouts?: (keyof GitPort)[];
  /**
   * The work tree the deployment-shape questions are asked of (ADR-0059).
   * Default none: `showToplevel`, `isIgnored` and `gitlinksAmong` cannot
   * answer, because a commit graph alone describes no filesystem.
   */
  workTree?: FakeWorkTree;
  /**
   * The fetches this clone recorded, one entry per FETCH_HEAD line: `ref` as
   * `<remote>/<branch>`, the `sha` that fetch wrote, and the epoch ms `at` it
   * ran. An entry with `worktree` set models `<common>/worktrees/<name>/
   * FETCH_HEAD`, a fetch run from that linked worktree, which `fetchedSince`
   * ignores exactly as the real one does. Git rewrites the main checkout's
   * file whole on every fetch, so only the entries sharing the newest `at`
   * are in it. Default none: nothing was ever fetched.
   */
  fetchHeads?: Array<{ ref: string; sha: string; at: number; worktree?: string }>;
};

/** What a {@link FakeCommitGraph}'s clone says about its own files. */
export type FakeWorkTree = {
  /**
   * The top level, which `showToplevel` answers for any directory at or under
   * it, spelled with forward slashes as git prints it.
   */
  toplevel: string;
  /**
   * Paths relative to the top level that `check-ignore` reports ignored,
   * matched exactly as asked: a directory with its trailing slash.
   */
  ignored?: string[];
  /** Paths relative to the top level that the index holds as gitlinks. */
  gitlinks?: string[];
};

/** Is `dir` the directory `root` or inside it, folding case where the filesystem does? */
function withinDir(root: string, dir: string): boolean {
  const fold = (path: string) =>
    process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
  const top = fold(resolve(root));
  const at = fold(resolve(dir));
  return at === top || at.startsWith(top.endsWith(sep) ? top : top + sep);
}

/** The methods that answer a {@link GitAnswer}, and so can report a timeout. */
const ANSWERING_METHODS: ReadonlySet<keyof GitPort> = new Set<keyof GitPort>([
  "headFullSha",
  "repoFacts",
  "showToplevel",
  "partialCloneFilters",
  "isIgnored",
  "gitlinksAmong",
  "refTips",
  "localBranchExists",
  "remoteDefaultBranch",
  "firstParentLine",
  "isAncestor",
  "mergeBases",
  "reachableCommits",
  "refsDigest",
  "firstParentHistory",
  "fetchedSince",
  "changedFilesSince",
]);

function timedOutAnswer(method: keyof GitPort): unknown {
  if (ANSWERING_METHODS.has(method)) return GIT_TIMED_OUT;
  if (method === "trackingRef") {
    return { ok: true, ref: null, unanswered: "git-timed-out" } satisfies TrackingRefResolution;
  }
  return null;
}

/** Wrap every method so the ones `timeouts()` names answer as timed out. */
function withTimeouts(port: GitPort, timeouts: () => readonly (keyof GitPort)[]): GitPort {
  type Method = (this: unknown, ...args: unknown[]) => Promise<unknown>;
  const wrapped: Partial<Record<keyof GitPort, Method>> = {};
  for (const name of Object.keys(port) as (keyof GitPort)[]) {
    const method = port[name] as Method;
    wrapped[name] = function (this: unknown, ...args: unknown[]) {
      if (timeouts().includes(name)) return Promise.resolve(timedOutAnswer(name));
      return method.apply(this ?? wrapped, args);
    };
  }
  return wrapped as unknown as GitPort;
}

/**
 * Queries over a {@link FakeCommitGraph}, re-reading it on every call.
 *
 * Every parent a commit names must be held, unless the commit is on the
 * shallow boundary. Git does not skip a missing parent the way a filter would
 * (`rev-list --first-parent` dies on a missing first parent), and a fake that
 * skipped it would walk a merge's second parent as its first-parent line. So
 * such a graph is refused outright, on the call that reads it: a shallow
 * clone is modelled with `shallow.boundary`, never by leaving commits out.
 */
function graphModel(graph: FakeCommitGraph) {
  const lower = (sha: string) => sha.trim().toLowerCase();
  const boundary = () => new Set((graph.shallow?.boundary ?? []).map(lower));
  const commits = () => {
    const all = new Map(graph.commits.map((commit) => [lower(commit.sha), commit]));
    const cut = boundary();
    for (const [sha, commit] of all) {
      if (cut.has(sha)) continue;
      const missing = (commit.parents ?? []).map(lower).find((parent) => !all.has(parent));
      if (missing !== undefined) {
        throw new Error(
          `createFakeGit: commit ${sha} names parent ${missing}, which the graph does not ` +
            `hold. List it, or put ${sha} in shallow.boundary to model a shallow clone.`,
        );
      }
    }
    return all;
  };
  const refs = () =>
    new Map(Object.entries(graph.refs).map(([ref, sha]) => [ref, lower(sha)] as const));

  /** The parents git walks from `sha`: none from a shallow boundary commit. */
  const parentsOf = (
    sha: string,
    all: Map<string, FakeGraphCommit>,
    cut: Set<string>,
  ): string[] => (cut.has(sha) ? [] : (all.get(sha)?.parents ?? []).map(lower));

  /** The first-parent line from `tip`, newest first; empty when `tip` is not held. */
  const line = (tip: string): string[] => {
    const all = commits();
    const cut = boundary();
    const out: string[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = lower(tip); at && all.has(at) && !seen.has(at); ) {
      seen.add(at);
      out.push(at);
      at = parentsOf(at, all, cut)[0];
    }
    return out;
  };

  /** Every held commit reachable from `roots`, the roots included. */
  const ancestors = (roots: readonly string[]): Set<string> => {
    const all = commits();
    const cut = boundary();
    const found = new Set<string>();
    const queue = roots.map(lower).filter((sha) => all.has(sha));
    while (queue.length > 0) {
      const sha = queue.pop()!;
      if (found.has(sha)) continue;
      found.add(sha);
      queue.push(...parentsOf(sha, all, cut));
    }
    return found;
  };

  return {
    has: (sha: string) => commits().has(lower(sha)),
    /**
     * Every held commit, by lower-case sha. Each call re-reads the whole
     * graph, so a caller looking up many commits reads it once.
     */
    held: commits,
    refs,
    head: () => (graph.head ? lower(graph.head) : null),
    boundary: () => [...boundary()].sort(),
    line,
    ancestors,
    reachable: () => {
      const head = graph.head ? [graph.head] : [];
      return ancestors([...refs().values(), ...head, ...(graph.reflogOnly ?? [])]);
    },
    /** `rev-list --first-parent --count exclude..include`, as git counts it. */
    count: (exclude: string, include: string): number => {
      const excluded = ancestors([exclude]);
      return line(include).filter((sha) => !excluded.has(sha)).length;
    },
    /**
     * `merge-base --all a b`: the common ancestors no other common ancestor
     * descends from, sorted. A boundary commit is a root, as git reads it.
     */
    mergeBases: (a: string, b: string): string[] => {
      const fromA = ancestors([a]);
      const common = [...ancestors([b])].filter((sha) => fromA.has(sha));
      return common
        .filter((base) =>
          common.every((other) => other === base || !ancestors([other]).has(base)),
        )
        .sort();
    },
  };
}

/**
 * The URL a fake remote's fetches record, through the real {@link fetchHeadUrl}
 * so a fake FETCH_HEAD line is shaped exactly as git's.
 */
function fakeRemoteUrl(remote: string): string {
  return fetchHeadUrl(`file:///fake/${remote}.git`);
}

/** The test adapter — the second adapter that makes this seam real. */
export function createFakeGit(fixture: FakeGitFixture = {}): GitPort {
  const graphFixture = fixture.graph;
  const graph = graphFixture ? graphModel(graphFixture) : null;
  // Branch answers exist only for a fixture that declared a repo at all.
  const topology = graph || fixture.headSha ? (fixture.trunk ?? {}) : null;
  const trunkName = topology?.name ?? "main";
  const branches = topology?.branches ?? [trunkName];

  const remoteRefExists = (ref: string): boolean =>
    graph
      ? graph.refs().has(`refs/remotes/${ref}`)
      : (topology?.remoteRefs ?? []).includes(ref);

  // The real resolution order over the fixture's refs. Only the trunk carries
  // a modelled upstream; any other branch has none configured.
  const trackingRefOf = async (trunk: string): Promise<TrackingRefResolution> => {
    if (!topology) return { ok: true, ref: null };
    const upstream = graph ? graphFixture?.upstream : topology.upstream;
    return resolveTrackingRef(trunk, {
      upstream: async () => answered(trunk === trunkName ? (upstream ?? null) : null),
      exists: async (ref) => answered(remoteRefExists(ref)),
    });
  };

  // Without a graph, the Lag fixture's newest commit is the one tip the fake
  // can name: the local trunk's, exactly what the old branch-named walk read.
  const flatTrunkRef = `refs/heads/${trunkName}`;
  const flatTip = (): string | null =>
    fixture.trunkHistory && branches.includes(trunkName)
      ? (fixture.trunkHistory[0]?.sha.toLowerCase() ?? null)
      : null;

  const port: GitPort = {
    async headSha() {
      if (graph) return graph.head()?.slice(0, 7) ?? null;
      return fixture.headSha ?? null;
    },
    async headFullSha() {
      const head = graph?.head();
      return head ? answered(head) : GIT_FAILED;
    },
    async repoFacts(cwd) {
      if (!graph) return GIT_FAILED;
      const cut = graph.boundary();
      // The top level `showToplevel` answers, where a work tree is modelled,
      // so a caller reusing this one sees the same directory.
      const tree = graphFixture?.workTree;
      return answered({
        commonDir: resolve(cwd, ".git"),
        toplevel:
          tree && withinDir(tree.toplevel, cwd) ? toPosixPath(resolve(tree.toplevel)) : resolve(cwd),
        shallow: cut.length > 0,
        shallowKey: cut.length > 0 ? shallowKeyOf(cut.map((sha) => `${sha}\n`).join("")) : "full",
      });
    },
    async showToplevel(dir) {
      const tree = graphFixture?.workTree;
      if (!tree || !withinDir(tree.toplevel, dir)) return GIT_FAILED;
      return answered(toPosixPath(resolve(tree.toplevel)));
    },
    async partialCloneFilters() {
      if (!graph) return GIT_FAILED;
      return answered([...new Set(graphFixture?.partialFilters ?? [])].sort());
    },
    async isIgnored(cwd, path) {
      const tree = graphFixture?.workTree;
      if (!tree || !withinDir(tree.toplevel, cwd)) return GIT_FAILED;
      return answered((tree.ignored ?? []).includes(path));
    },
    async gitlinksAmong(cwd, paths) {
      const tree = graphFixture?.workTree;
      if (!tree || !withinDir(tree.toplevel, cwd)) return GIT_FAILED;
      const gitlinks = new Set(tree.gitlinks ?? []);
      return answered([...new Set(paths.filter((path) => gitlinks.has(path)))].sort());
    },
    async refTips(_cwd, refs) {
      if (!refs.every(isFullRefname)) return GIT_FAILED;
      const tips = new Map<string, string>();
      if (graph) {
        const all = graph.refs();
        for (const ref of refs) {
          const sha = all.get(ref);
          if (sha) tips.set(ref, sha);
        }
        return answered(tips);
      }
      if (!fixture.trunkHistory || refs.some((ref) => ref !== flatTrunkRef)) return GIT_FAILED;
      const tip = flatTip();
      if (tip && refs.length > 0) tips.set(flatTrunkRef, tip);
      return answered(tips);
    },
    async firstParentLine(_cwd, tip) {
      if (!graph || !isFullSha(tip) || !graph.has(tip)) return GIT_FAILED;
      return answered(indexFirstParentLine(graph.line(tip)));
    },
    async isAncestor(_cwd, ancestor, descendant) {
      if (!graph || !isFullSha(ancestor) || !isFullSha(descendant)) return GIT_FAILED;
      if (!graph.has(ancestor) || !graph.has(descendant)) return GIT_FAILED;
      return answered(graph.ancestors([descendant]).has(ancestor.toLowerCase()));
    },
    async mergeBases(_cwd, a, b) {
      if (!graph || !isFullSha(a) || !isFullSha(b)) return GIT_FAILED;
      if (!graph.has(a) || !graph.has(b)) return GIT_FAILED;
      return answered(graph.mergeBases(a, b));
    },
    async reachableCommits() {
      return graph ? answered(graph.reachable()) : GIT_FAILED;
    },
    async refsDigest() {
      if (!graph) return GIT_FAILED;
      const lines = [...graph.refs()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([ref, sha]) => `${sha} ${ref}`);
      return answered(refsDigestOf(lines));
    },
    async gitVersion() {
      return graphFixture?.gitVersion ? parseGitVersion(graphFixture.gitVersion) : null;
    },
    async changedFilesSince() {
      return fixture.changedFiles ? answered(new Set(fixture.changedFiles.map(toPosixPath))) : GIT_FAILED;
    },
    async dirtyFiles() {
      return fixture.dirtyFiles ? fixture.dirtyFiles.map(toPosixPath) : null;
    },
    async renamedFilesSince() {
      return fixture.renames ? new Map(Object.entries(fixture.renames)) : null;
    },
    async showFileAtSha(_cwd, sha, path) {
      return fixture.filesAtSha?.[`${sha}:${toPosixPath(path)}`] ?? null;
    },
    async listFiles(_cwd, opts) {
      if (!fixture.files) return null;
      return opts?.untracked
        ? [...fixture.files, ...(fixture.untrackedFiles ?? [])].map(toPosixPath)
        : fixture.files.map(toPosixPath);
    },
    async listFilesWithShas() {
      if (!fixture.fileShas) return null;
      return new Map(
        Object.entries(fixture.fileShas).map(([path, sha]) => [toPosixPath(path), sha]),
      );
    },

    async currentBranch() {
      if (!topology) return null;
      if (topology.branch !== undefined || !graph) return topology.branch ?? trunkName;
      // The branch whose tip HEAD sits at, the trunk first; else detached.
      const head = graph.head();
      const all = graph.refs();
      if (head && all.get(flatTrunkRef) === head) return trunkName;
      const local = [...all]
        .filter(([ref, sha]) => ref.startsWith("refs/heads/") && sha === head)
        .map(([ref]) => ref.slice("refs/heads/".length))
        .sort();
      return local[0] ?? "HEAD";
    },

    async localBranchExists(_cwd, branch) {
      if (!topology) return answered(false);
      if (graph) return answered(isBranchName(branch) && graph.refs().has(`refs/heads/${branch}`));
      return answered(branches.includes(branch));
    },

    async firstParentHistory(_cwd, opts) {
      if (!isFullSha(opts.tip)) return GIT_FAILED;
      const bound = (commits: TrunkCommit[]) =>
        opts.limit ? commits.slice(0, Math.max(1, Math.floor(opts.limit))) : commits;
      if (graph) {
        if (!graph.has(opts.tip)) return GIT_FAILED;
        const held = graph.held();
        return answered(
          bound(
            graph.line(opts.tip).map((sha) => {
              const commit = held.get(sha);
              return {
                sha,
                committedAt: commit?.committedAt ?? 0,
                files: (commit?.files ?? []).map(toPosixPath),
              };
            }),
          ),
        );
      }
      const tip = flatTip();
      if (!fixture.trunkHistory || !tip || opts.tip.toLowerCase() !== tip) return GIT_FAILED;
      return answered(bound([...fixture.trunkHistory]));
    },

    async trackingRef(_cwd, trunk) {
      return trackingRefOf(trunk);
    },

    async lastFetchAt(_cwd, trackingRef) {
      // The fixture dates the Tracking ref's last fetch; any other ref, or
      // none, has no fetch on record, as the real adapter reports.
      if (!topology || !trackingRef || !remoteRefExists(trackingRef)) return null;
      return topology.fetchedAt ?? null;
    },

    async fetchedSince(_cwd, trackingRef, sinceMs, { atSha }) {
      if (!graph) return GIT_FAILED;
      const judged = atSha.trim().toLowerCase();
      const slash = trackingRef.indexOf("/");
      const remote = trackingRef.slice(0, Math.max(0, slash));
      const now = graph.refs().get(`refs/remotes/${trackingRef}`);
      // Bound to the tip placement judged, as the real adapter is: a ref that
      // has moved off it since answers false, whatever the file records.
      if (
        !isFullSha(judged) ||
        !isBranchName(trackingRef) ||
        !REMOTE_PATTERN.test(remote) ||
        now !== judged
      ) {
        return answered(false);
      }
      // The main checkout's FETCH_HEAD, as the last fetch run there left it,
      // judged by the same line test the real adapter applies.
      const common = (graphFixture?.fetchHeads ?? []).filter((entry) => entry.worktree === undefined);
      if (common.length === 0) return answered(false);
      const at = Math.max(...common.map((entry) => entry.at));
      const content = common
        .filter((entry) => entry.at === at)
        .map((entry) => {
          const cut = entry.ref.indexOf("/");
          const url = fakeRemoteUrl(entry.ref.slice(0, Math.max(0, cut)));
          return `${entry.sha}\t\tbranch '${entry.ref.slice(cut + 1)}' of ${url}`;
        })
        .join("\n");
      const want = {
        branch: trackingRef.slice(slash + 1),
        url: fakeRemoteUrl(remote),
        sha: judged,
      };
      return answered(at >= sinceMs && recordsTrackedFetch(content, want));
    },

    async compareWithTrackingRef(cwd, branch, opts) {
      const self: GitPort = this ?? port;
      const { localSha, trackingSha } = opts ?? {};
      if (!pinsAreFull(localSha, trackingSha)) return null;
      if (graph) {
        if (!isBranchName(branch)) return null;
        const resolution = await self.trackingRef(cwd, branch);
        const tracking = resolution.ok ? resolution.ref : null;
        if (!tracking) return null;
        const all = graph.refs();
        const local = localSha ?? all.get(`refs/heads/${branch}`);
        const remote = trackingSha ?? all.get(`refs/remotes/${tracking}`);
        // A pin the clone does not hold is git's "bad revision".
        if (!local || !remote || !graph.has(local) || !graph.has(remote)) return null;
        return {
          trackingRef: tracking,
          trackingOnly: graph.count(local, remote),
          localOnly: graph.count(remote, local),
          fetchedAt: await self.lastFetchAt(cwd, tracking),
        };
      }
      // Only the trunk carries modelled counts; any other branch answers as a
      // local-only branch does. A full pin is accepted and ignored: the
      // fixture declares the counts, not the history.
      if (!topology || branch !== trunkName) return null;
      const resolution = await self.trackingRef(cwd, branch);
      const tracking = resolution.ok ? resolution.ref : null;
      if (!tracking) return null;
      return {
        trackingRef: tracking,
        trackingOnly: topology.tracking?.trackingOnly ?? 0,
        localOnly: topology.tracking?.localOnly ?? 0,
        fetchedAt: await self.lastFetchAt(cwd, tracking),
      };
    },

    async remoteDefaultBranch(_cwd, remote) {
      if (!topology) return answered(null);
      if (remote !== "origin") return answered(topology.remoteDefaults?.[remote] ?? null);
      return answered(
        topology.originDefault === undefined ? trunkName : topology.originDefault,
      );
    },
  };

  return graphFixture ? withTimeouts(port, () => graphFixture.timeouts ?? []) : port;
}
