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
 *     fetches: CodeWiki reads git state and never moves it. Each
 *     spawn merges `GIT_NO_LAZY_FETCH=1` into this process's environment, so
 *     on git 2.45 and later a partial clone's missing object is an error
 *     rather than a network read. Older git ignores the variable, which is why
 *     callers gate historical reads on the clone's filter and version as well;
 *   - a failure reads one of two ways. A few long-standing calls degrade to
 *     `null` on any git failure (not a repo, unknown sha, timeout), and
 *     callers map `null` to their own domain default. Every other call
 *     answers a {@link GitAnswer}, because a walk that ran out of time and one
 *     git refused lead to different verdicts, and neither is an empty answer:
 *     a repository too large to answer in bounds must never read as "absent";
 *   - a hung git (network FS, lock contention) must never pin a request:
 *     every call carries a timeout;
 *   - args pass as discrete argv elements (`execFile`, no shell), so shas and
 *     paths never meet quoting/escape pathology — but `execFile` only defeats
 *     the *shell*, not git's own option parsing, so every caller-supplied sha
 *     is shape-checked here before it can become argv (see {@link isSha}), and
 *     the placement primitives take only full shas git itself printed
 *     ({@link isFullSha});
 *   - one path vocabulary: every path the port takes or answers is relative
 *     to `cwd`, the source root, in posix spelling, which is how `ls-files`
 *     prints paths and how frontmatter References and the routing map store
 *     them. Diffs and the Lag walk run under `--relative` and blob reads name
 *     `<sha>:./<path>`, so a source root below the repository's top level (a
 *     monorepo's package) compares like with like, and what lies outside it
 *     is not listed. A caller that needs the whole work tree asks at its top
 *     level ({@link GitPort.showToplevel}), and a caller that memoizes an
 *     answer per clone keys it on `cwd` as well.
 */

import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { readEnvInt } from "@/lib/util/fail-closed-env";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { containsPath, toPosixPath } from "@/lib/util/path";

import {
  answered,
  GIT_FAILED,
  GIT_TIMED_OUT,
  isBranchName,
  isFullRefname,
  isFullSha,
  isRevisionName,
  isSha,
  pinsAreFull,
  recordsTrackedFetch,
  refsDigestOf,
  REMOTE_PATTERN,
  resolveTrackingRef,
  trunkRemoteFromEnv,
  shallowKeyOf,
  unanswered,
  type GitAnswer,
  type GitRun,
  type TrackedFetch,
  type TrackingRefResolution,
} from "./git-internal";

/** The shared vocabulary is this module's public surface too — see {@link ./git-internal}. */
export {
  FULL_SHA_PATTERN,
  gitCauseText,
  isBranchName,
  isFullSha,
  isRevisionName,
  isSha,
  STORED_SHA_PATTERN,
  TRUNK_REMOTE_ENV,
  type GitAnswer,
  type GitCause,
  type GitRun,
} from "./git-internal";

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
  return readEnvInt(GIT_HISTORY_TIMEOUT_ENV, process.env[GIT_HISTORY_TIMEOUT_ENV], {
    fallback: HISTORY_TIMEOUT_MS,
    min: 1_000,
  });
}

/** {@link runGit} under {@link historyTimeoutMs}. */
function runHistoryGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  return runGit(cwd, args, { timeoutMs: historyTimeoutMs() });
}


/* ------------------------------------------------------------------------- */
/* The runner                                                                */
/* ------------------------------------------------------------------------- */

/**
 * The variable git 2.45 and later honour by refusing to fetch a missing object
 * from a promisor remote. Set on every spawn.
 */
const LAZY_FETCH_ENV = "GIT_NO_LAZY_FETCH";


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

// An untrusted checkout must not supply git.exe through Windows' cwd lookup.
async function isolatedExecutable(cwd: string, signal?: AbortSignal): Promise<string | null> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    signal?.throwIfAborted();
    const path = dir.replace(/^"|"$/g, "");
    if (!isAbsolute(path) || containsPath(cwd, path)) continue;
    try {
      const file = await realpath(join(path, process.platform === "win32" ? "git.exe" : "git"));
      if (containsPath(cwd, file) || !(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch {
      // The next installed executable may be readable.
    }
  }
  return null;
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
  opts: { timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal; isolated?: boolean } = {},
): Promise<GitRun> {
  try {
    const env = spawnEnv();
    if (opts.isolated) {
      for (const key of Object.keys(env)) if (/^git_/i.test(key)) delete env[key];
      Object.assign(env, { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
    }
    const prefix = opts.isolated ? ["--no-replace-objects", "-c", "core.fsmonitor=false"] : [];
    const executable = opts.isolated ? await isolatedExecutable(cwd, opts.signal) : "git";
    if (!executable) return { ok: false, kind: "spawn", code: "ENOENT", stderr: "Git is not installed on an absolute PATH entry." };
    const { stdout } = await execFile(executable, [...prefix, ...args], {
      cwd,
      timeout: opts.timeoutMs ?? TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
      env,
      signal: opts.signal,
      windowsHide: true,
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

type GitVersionFloor = readonly [major: number, minor: number, patch: number];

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
 * clone's filter on every version, because the guard only stops a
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
/* Clone facts and first-parent lines                                        */
/* ------------------------------------------------------------------------- */

/** What one `rev-parse` says about a clone, plus the digest its memos key on. */
type RepoFacts = {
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
type LineLookup =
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
      if (!isSha(needle)) return { kind: "non-member" };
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
  /**
   * Short HEAD sha. Unanswered when `cwd` is in no repository git will open,
   * HEAD is unborn, or git did not answer in time: a refusal that reads
   * "no HEAD commit" must not be what a timeout says.
   */
  headSha(cwd: string): Promise<GitAnswer<string>>;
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
   * --reflog`): what "in clone" means. A commit merely present in
   * the object store, or fetchable, is not in it.
   */
  reachableCommits(cwd: string): Promise<GitAnswer<ReadonlySet<string>>>;
  /**
   * A digest of every ref and the sha it names (`for-each-ref`), so a cache
   * whose rows depended on {@link reachableCommits} can tell, for one cheap
   * spawn, whether any ref has moved since. Reflog entries are not in it:
   * {@link headReflogsStamp} covers the HEAD reflogs.
   */
  refsDigest(cwd: string): Promise<GitAnswer<string>>;
  /**
   * The size and mtime of the HEAD reflog of the main worktree and of each
   * linked one, under the clone's `commonDir` (from {@link repoFacts}). Every
   * move of a HEAD appends to its reflog, so a checkout that leaves a commit
   * named only there moves this stamp while no ref moves. A missing log (none
   * written yet, or the reftable backend, which keeps reflogs in its tables)
   * stamps as absent: the check is inert there, never wrong. Read from disk,
   * no spawn, so it never fails.
   */
  headReflogsStamp(commonDir: string): Promise<string>;
  /** The git binary's version, read once per process; null when unreadable. */
  gitVersion(): Promise<GitVersion | null>;
  /**
   * The commit a revision name (`origin/main`, `HEAD~3`, a sha) names, as a
   * full sha; null when it names none in this repository. Unanswered when
   * git could not say, or the name is shaped like an option
   * ({@link isRevisionName}).
   */
  resolveCommit(cwd: string, revision: string): Promise<GitAnswer<string | null>>;
  /**
   * Every file that differs between two commits, with renames paired
   * (`--name-status -M`). Rename detection compares blob contents, and a
   * clone missing a blob fails rather than fetching it.
   */
  changesBetween(cwd: string, before: string, after: string): Promise<GitAnswer<FileChange[]>>;
  /**
   * Paths changed between `sha` and the working tree (committed + staged +
   * unstaged all count). Unanswered when git refused the baseline or ran out
   * of time, which Drift words apart (design P7).
   *
   * `--no-renames`: rename detection compares blob contents, which a blobless
   * clone would have to fetch, and a rename then lists its old path as well
   * as its new one, which is the Reference a Page most likely still cites.
   * `sha` must come from placement (`placedSha`), never a stored value.
   */
  changedFilesSince(cwd: string, sha: string): Promise<GitAnswer<Set<string>>>;
  /**
   * Paths dirty against HEAD (staged + unstaged, the "what did I just touch"
   * set for drift repair). Asked at the top level, this is the whole work
   * tree's.
   *
   * `--no-renames`, as {@link changedFilesSince}: git's default rename
   * detection prints a staged rename as its new path alone, which hides the
   * old one twice over. `check_drift`'s dirty default would miss every Page
   * still citing the old path, and a source file moved into an in-repo wiki
   * dir would vanish from the Revalidation's clean check once that check
   * leaves the wiki's own paths out (`verified_source_clean`). Both
   * sides are listed, whatever the user's `diff.renames`.
   */
  dirtyFiles(cwd: string): Promise<GitAnswer<string[]>>;
  /**
   * old-path → new-path renames between `sha` and the working tree. Rename
   * detection reads historical blobs, so callers pass only a placed sha
   * (`placedSha`), and only where the clone may read blobs without a lazy
   * fetch (`facts.history.blobs`).
   */
  renamedFilesSince(cwd: string, sha: string): Promise<GitAnswer<Map<string, string>>>;
  /**
   * File contents as of `sha`. Unanswered when git cannot produce them,
   * including when `sha` holds no such file: git exits alike for that and for
   * an object it lacks. A historical blob read: callers pass only a placed
   * sha (`placedSha`) or one git itself printed, and only where
   * `facts.history.blobs` allows it.
   */
  showFileAtSha(cwd: string, sha: string, path: string): Promise<GitAnswer<string>>;
  /**
   * Repo file listing (posix): tracked files, plus untracked-but-not-ignored
   * ones when `untracked` is set. As `ls-files` prints them, only the files
   * below `cwd`, relative to it. Unanswered when git could not list them,
   * which is never an empty repository: a caller that reads it as one plans
   * from a File universe it does not have.
   */
  listFiles(cwd: string, opts?: { untracked?: boolean }): Promise<GitAnswer<string[]>>;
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
   * The checked-out branch name; the literal `"HEAD"` when detached,
   * unanswered when git could not say. Used to name the branch back to a
   * caller whose write was refused for being off the **Trunk**,
   * which must not call a HEAD detached because git failed to name its branch.
   */
  currentBranch(cwd: string): Promise<GitAnswer<string>>;
  /**
   * Whether `refs/heads/<branch>` resolves locally; unanswered when git could
   * not say. Trunk resolution tells the two apart: a branch it could not
   * check might be the trunk, so a failed probe must never read as "no such
   * branch" and hand detection to the next candidate.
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
   * touched — the one git pass **Lag** counts against.
   *
   * First-parent, not ancestry: a commit merged in from a side branch *is* an
   * ancestor of the trunk yet holds no position in the total order Lag counts
   * against, and squash-merge deletes it outright, so only that line is an
   * order a Page anchor can hold a position in. `tip` is the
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
   * git version.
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
   * The remote this port measures the trunk against ahead of the upstream →
   * origin order, or undefined for that order. The system port
   * reads `CODEWIKI_TRUNK_REMOTE` unless {@link createSystemGit} pinned one,
   * so a caller with its own remote (the bench's private anchor) needs no
   * process-wide variable.
   */
  trunkRemote(): string | undefined;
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
   * confirmation is authority, not a label: the user's decision of
   * 2026-09-25 validates it against the common dir's FETCH_HEAD
   * alone.
   */
  lastFetchAt(cwd: string, trackingRef?: string | null): Promise<number | null>;
  /**
   * Whether the main checkout fetched `trackingRef` (`<remote>/<branch>`) at
   * `atSha`, at or after `sinceMs`, epoch ms: the one proof a
   * **Missing-evidence confirmation** accepts. It reads exactly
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
   * sha match narrows that rule: an entry at another sha means the ref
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
   * An annotation, never an input: CodeWiki does not fetch, so the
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


/** One first-parent Trunk commit: its identity, when it landed, what it touched. */
export type TrunkCommit = {
  /** Full 40-char sha. Page anchors are short, so callers match by prefix. */
  sha: string;
  /** Commit timestamp, epoch milliseconds. */
  committedAt: number;
  /**
   * Posix paths this commit touched below `cwd`, relative to it. A commit
   * that touched nothing there is still listed, with none: it still holds its
   * position in the order.
   */
  files: string[];
};

/** One file two commits disagree about ({@link GitPort.changesBetween}). */
export type FileChange = {
  /** Git's status letter, named; a type change or anything rarer reads as `modified`. */
  status: "added" | "deleted" | "modified" | "renamed" | "copied";
  /** The file's path after the change. */
  path: string;
  /** For a rename or a copy, the path it came from. */
  oldPath?: string;
};

const NAME_STATUS: Record<string, FileChange["status"]> = {
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
};

/**
 * A `diff --name-status -z` listing. The status and each path are separate
 * NUL-terminated records: `M\0path\0` for one-path statuses, `R<score>\0old\0
 * new\0` for renames and copies, so the stream is walked by status rather
 * than by line.
 */
export function parseNameStatus(stdout: string, pathSpelling = toPosixPath): FileChange[] {
  const records = splitNul(stdout);
  const changes: FileChange[] = [];
  for (let i = 0; i < records.length; ) {
    const code = records[i];
    const twoPaths = /^[RC]\d*$/.test(code);
    const first = records[i + 1];
    const second = records[i + 2];
    i += twoPaths ? 3 : 2;
    if (twoPaths) {
      if (first && second) {
        changes.push({
          status: NAME_STATUS[code[0]],
          path: pathSpelling(second),
          oldPath: pathSpelling(first),
        });
      }
    } else if (first) {
      changes.push({ status: NAME_STATUS[code[0]] ?? "modified", path: pathSpelling(first) });
    }
  }
  return changes;
}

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


/**
 * One per-worktree git file, for every worktree of a clone: the main
 * worktree's at `<commonDir>/<rel>`, then each linked one's at
 * `<commonDir>/worktrees/<id>/<rel>` in id order. The one reader of git's
 * on-disk worktree layout.
 */
async function worktreeGitFiles(commonDir: string, rel: string): Promise<string[]> {
  const linked = await readdir(join(commonDir, "worktrees")).catch(() => [] as string[]);
  return [join(commonDir, rel), ...[...linked].sort().map((id) => join(commonDir, "worktrees", id, rel))];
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
 * confirmation, reads the common dir's file alone (the user's decision of
 * 2026-09-25).
 */
async function newestTrackedFetch(
  commonDir: string,
  want: TrackedFetch,
): Promise<number | null> {
  const times = await Promise.all(
    (await worktreeGitFiles(commonDir, "FETCH_HEAD")).map(async (path) => {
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

/** The real adapter's methods but the two that depend on its trunk remote. */
const SYSTEM_GIT: Omit<GitPort, "trackingRef" | "trunkRemote"> = {
  async headSha(cwd) {
    const result = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
    if (!result.ok) return unanswered(result);
    const sha = result.stdout.trim();
    return sha ? answered(sha) : GIT_FAILED;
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

  async headReflogsStamp(commonDir) {
    const logs = await worktreeGitFiles(commonDir, join("logs", "HEAD"));
    const stamps = await Promise.all(
      logs.map(async (log) => {
        try {
          const s = await stat(log);
          return `${log}\0${s.size}:${s.mtimeMs}`;
        } catch {
          return `${log}\0absent`;
        }
      }),
    );
    return stamps.join("\0");
  },

  async gitVersion() {
    return readGitVersion();
  },

  async resolveCommit(cwd, revision) {
    if (!isRevisionName(revision)) return GIT_FAILED;
    const result = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${revision}^{commit}`,
    ]);
    // `--verify --quiet` exits 1, silently, for a name that resolves to no
    // commit; 128 (no repository) and a timeout are git failing.
    if (!result.ok) {
      return result.kind === "exit" && result.code === 1 ? answered(null) : unanswered(result);
    }
    const sha = result.stdout.trim().toLowerCase();
    return isFullSha(sha) ? answered(sha) : GIT_FAILED;
  },

  async changesBetween(cwd, before, after) {
    if (!isSha(before) || !isSha(after)) return GIT_FAILED;
    const result = await runHistoryGit(cwd, [
      "diff",
      "--relative",
      "--name-status",
      "-z",
      "-M",
      before,
      after,
    ]);
    if (!result.ok) return unanswered(result);
    return answered(parseNameStatus(result.stdout));
  },

  async changedFilesSince(cwd, sha) {
    if (!isSha(sha)) return GIT_FAILED;
    const result = await runHistoryGit(cwd, [
      "diff",
      "--relative",
      "--name-only",
      "-z",
      "--no-renames",
      sha,
    ]);
    if (!result.ok) return unanswered(result);
    return answered(new Set(splitNul(result.stdout).map(toPosixPath)));
  },

  async dirtyFiles(cwd) {
    const result = await runGit(cwd, [
      "diff",
      "--relative",
      "--name-only",
      "-z",
      "--no-renames",
      "HEAD",
    ]);
    if (!result.ok) return unanswered(result);
    return answered(splitNul(result.stdout).map(toPosixPath));
  },

  async renamedFilesSince(cwd, sha) {
    if (!isSha(sha)) return GIT_FAILED;
    const result = await runHistoryGit(cwd, [
      "diff",
      "--relative",
      "--name-status",
      "-z",
      "--find-renames",
      sha,
    ]);
    if (!result.ok) return unanswered(result);
    const renames = new Map<string, string>();
    for (const change of parseNameStatus(result.stdout)) {
      if (change.status === "renamed" && change.oldPath) renames.set(change.oldPath, change.path);
    }
    return answered(renames);
  },

  async showFileAtSha(cwd, sha, path) {
    if (!isSha(sha)) return GIT_FAILED;
    // `./` resolves the path from `cwd`, not from the top level.
    const result = await runHistoryGit(cwd, ["show", `${sha}:./${toPosixPath(path)}`]);
    return result.ok ? answered(result.stdout) : unanswered(result);
  },

  async listFiles(cwd, opts) {
    const args = opts?.untracked
      ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
      : ["ls-files", "-z"];
    const result = await runGit(cwd, args);
    if (!result.ok) return unanswered(result);
    return answered(splitNul(result.stdout).map(toPosixPath));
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
    const result = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!result.ok) return unanswered(result);
    const branch = result.stdout.trim();
    return branch ? answered(branch) : GIT_FAILED;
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
      "--relative",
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
    // Called on the whole port these methods were spread into (createSystemGit).
    const port = (this as GitPort | undefined) ?? systemGit;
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

/** How the real adapter probes a clone for its Tracking ref candidates. */
function trackingRefProbes(cwd: string, trunk: string): Parameters<typeof resolveTrackingRef>[1] {
  return {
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
  };
}

/**
 * The real adapter: spawns `git` in the target codebase. `trunkRemote` pins
 * the remote that holds the trunk's Tracking ref; without it the port reads
 * `CODEWIKI_TRUNK_REMOTE` on each resolution.
 */
export function createSystemGit(options: { trunkRemote?: string } = {}): GitPort {
  const trunkRemote = () => options.trunkRemote ?? trunkRemoteFromEnv();
  return {
    ...SYSTEM_GIT,
    trunkRemote,
    trackingRef: (cwd, trunk) =>
      resolveTrackingRef(trunk, trackingRefProbes(cwd, trunk), trunkRemote()),
  };
}

/** The real adapter, under `CODEWIKI_TRUNK_REMOTE`. */
export const systemGit: GitPort = createSystemGit();
