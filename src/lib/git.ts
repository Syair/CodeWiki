/**
 * The GitPort — CodeWiki's one seam to git.
 *
 * Every feature that consults the target repo's history (drift detection's
 * changed-file baseline, repair's rename/`git show`
 * archaeology, the `generated_at_sha` stamp, code-graph file listing) speaks
 * to git through this interface instead of hand-rolling a child process.
 * Consumers accept an optional `git: GitPort` defaulting to {@link systemGit}
 * — the same injection discipline as drift's `SymbolResolver` — so tests can
 * substitute {@link createFakeGit} instead of building temp repos.
 *
 * One policy, owned here and nowhere else:
 *   - every call degrades to `null` on any git failure (not a repo, unknown
 *     sha, timeout) — callers map `null` to their own domain default;
 *   - a hung git (network FS, lock contention) must never pin a request:
 *     every call carries a timeout;
 *   - args pass as discrete argv elements (`execFile`, no shell), so shas and
 *     paths never meet quoting/escape pathology — but `execFile` only defeats
 *     the *shell*, not git's own option parsing, so every caller-supplied sha
 *     is shape-checked here before it can become argv (see {@link isSha});
 *   - returned paths are repo-relative posix, matching how frontmatter
 *     References and the routing map store them.
 */

import { execFile as execFileCb } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { toPosixPath } from "@/lib/util/path";

const execFile = promisify(execFileCb);

const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;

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

/**
 * A remote name allowed into a tracking-ref candidate. It arrives from
 * `CODEWIKI_TRUNK_REMOTE`, so it gets the same shape check a policy value does;
 * slashes are refused because the remote is joined to the trunk with one.
 */
const REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The env override naming which remote holds the trunk's tracking ref. */
export const TRUNK_REMOTE_ENV = "CODEWIKI_TRUNK_REMOTE";

/**
 * The **Tracking ref** resolution order, shared by both adapters so the fake
 * cannot model a different policy from the real one. Each candidate is taken
 * only when its ref exists in this clone:
 *
 *   1. the configured upstream of `refs/heads/<trunk>` (`git branch -u`), when
 *      it is a remote-tracking ref — a fork's clone tracking `upstream/main`
 *      is measured against that, not against its own `origin`;
 *   2. `refs/remotes/$CODEWIKI_TRUNK_REMOTE/<trunk>`, for a clone with no
 *      upstream configured;
 *   3. `refs/remotes/origin/<trunk>`.
 *
 * Per clone, never in `policy.json`: which remote holds the canonical trunk is
 * a fact about one checkout's remotes, and two developers sharing a wiki can
 * legitimately name it differently (CONTEXT.md, **Wiki policy**). Whichever
 * wins is named in every label, so falling through never misattributes.
 */
async function resolveTrackingRef(
  trunk: string,
  probe: {
    /** The trunk's configured upstream as `<remote>/<branch>`, or null. */
    upstream(): Promise<string | null>;
    exists(ref: string): Promise<boolean>;
  },
): Promise<string | null> {
  if (!isBranchName(trunk)) return null;
  const remote = process.env[TRUNK_REMOTE_ENV]?.trim();
  const candidates = [
    await probe.upstream(),
    remote && REMOTE_PATTERN.test(remote) ? `${remote}/${trunk}` : null,
    `origin/${trunk}`,
  ];
  for (const candidate of candidates) {
    if (candidate && isBranchName(candidate) && (await probe.exists(candidate))) {
      return candidate;
    }
  }
  return null;
}

export interface GitPort {
  /** Short HEAD sha; null when `cwd` has no usable git repo. */
  headSha(cwd: string): Promise<string | null>;
  /**
   * Repo-relative posix paths changed between `sha` and the working tree
   * (committed + staged + unstaged all count); null = no usable baseline.
   */
  changedFilesSince(cwd: string, sha: string): Promise<Set<string> | null>;
  /**
   * Repo-relative posix paths dirty against HEAD (staged + unstaged, the
   * "what did I just touch" set for drift repair); null on any git failure.
   */
  dirtyFiles(cwd: string): Promise<string[] | null>;
  /** old-path → new-path renames between `sha` and the working tree; null on failure. */
  renamedFilesSince(cwd: string, sha: string): Promise<Map<string, string> | null>;
  /** File contents as of `sha`; null when git can't produce them. */
  showFileAtSha(cwd: string, sha: string, path: string): Promise<string | null>;
  /**
   * Repo file listing (posix, repo-relative): tracked files, plus
   * untracked-but-not-ignored ones when `untracked` is set. Null on failure.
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
  /** True when `refs/heads/<branch>` resolves locally. */
  localBranchExists(cwd: string, branch: string): Promise<boolean>;
  /**
   * Is `sha` on the **first-parent** line of local `branch`? Null when git
   * cannot answer (not a repo, missing ref, malformed input) — a null must
   * never be read as `false`, because "unknown" and "off-trunk" carry
   * different caller-facing consequences (ADR-0040).
   *
   * First-parent, not ancestry: a commit merged in from a side branch *is* an
   * ancestor of the trunk yet holds no position in the total order Lag counts
   * against, and squash-merge deletes it outright.
   */
  firstParentContains(
    cwd: string,
    branch: string,
    sha: string,
  ): Promise<boolean | null>;
  /**
   * The branch `refs/remotes/origin/HEAD` names, without the remote prefix —
   * the first probe when auto-detecting an undeclared Trunk. Null when the ref
   * is unset (a common state in fresh clones) or unusable.
   */
  originDefaultBranch(cwd: string): Promise<string | null>;
  /**
   * The **Trunk**'s first-parent commits, newest first, each with the files it
   * touched — the one git pass **Lag** counts against (ADR-0041).
   *
   * First-parent for the same reason {@link firstParentContains} is: only that
   * line is a total order a Page anchor can hold a position in. `limit` bounds
   * the walk, which callers set from the oldest anchor they need to reach
   * rather than reading all history. Null on any git failure.
   */
  firstParentHistory(
    cwd: string,
    branch: string,
    opts?: { limit?: number },
  ): Promise<TrunkCommit[] | null>;
  /**
   * This clone's **Tracking ref** for `trunk`, as `<remote>/<branch>` (without
   * `refs/remotes/`): the trunk's configured upstream, else
   * `$CODEWIKI_TRUNK_REMOTE/<trunk>`, else `origin/<trunk>` — the first that
   * exists here (see {@link resolveTrackingRef}). Null when none does (a
   * local-only clone, never fetched) or git cannot answer.
   */
  trackingRef(cwd: string, trunk: string): Promise<string | null>;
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
   */
  lastFetchAt(cwd: string, trackingRef?: string | null): Promise<number | null>;
  /**
   * Local `refs/heads/<branch>` against this clone's {@link trackingRef},
   * counted along each side's first-parent line — the same line Lag counts
   * on, so the numbers speak its units — and labelled with the ref it read
   * and when this clone last fetched.
   *
   * An annotation, never an input: CodeWiki does not fetch (ADR-0040), so the
   * tracking ref is exactly as the last `git fetch` left it, and Lag still
   * counts against the local ref. What this buys is an explanation when two
   * clones of one wiki report different Lag. Null when there is no tracking
   * ref or git cannot answer.
   *
   * `localSha` pins the local side to the tip a Lag walk already read. Without
   * it the local ref is resolved again at call time, and a commit or pull
   * landing in between would describe a different commit from the one the
   * Lag figures name (the second-probe hazard `WikiLagMeasurement` avoids).
   * A `localSha` that is not a sha answers null rather than reaching argv.
   */
  compareWithTrackingRef(
    cwd: string,
    branch: string,
    opts?: { localSha?: string },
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
  /** Repo-relative posix paths this commit touched. */
  files: string[];
};

async function run(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFile("git", args, {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
    return stdout;
  } catch {
    return null;
  }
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
 * The absolute git common dir: the one `.git` every worktree of a clone
 * shares, and so the home of the refs a fetch updates. `rev-parse` prints it
 * relative to `cwd` (or absolute, which `resolve` keeps), so it is resolved
 * here.
 *
 * Never `--path-format=absolute`: that flag arrived in git 2.31, and an older
 * rev-parse echoes an unknown dash-argument to stdout and still exits 0, so
 * its answer would be the flag's own text followed by the dir. Output that is
 * not one line naming a path is refused for the same reason.
 */
async function gitCommonDir(cwd: string): Promise<string | null> {
  const out = (await run(cwd, ["rev-parse", "--git-common-dir"]))?.trim();
  if (!out || out.includes("\n") || out.startsWith("-")) return null;
  return resolve(cwd, out);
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

/** The real adapter: spawns `git` in the target codebase. */
export const systemGit: GitPort = {
  async headSha(cwd) {
    const out = await run(cwd, ["rev-parse", "--short", "HEAD"]);
    return out?.trim() || null;
  },

  async changedFilesSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const out = await run(cwd, ["diff", "--name-only", "-z", sha]);
    return out === null ? null : new Set(splitNul(out).map(toPosixPath));
  },

  async dirtyFiles(cwd) {
    const out = await run(cwd, ["diff", "--name-only", "-z", "HEAD"]);
    return out === null ? null : splitNul(out).map(toPosixPath);
  },

  async renamedFilesSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const out = await run(cwd, [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      sha,
    ]);
    if (out === null) return null;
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
    return run(cwd, ["show", `${sha}:${toPosixPath(path)}`]);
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
    if (!isBranchName(branch)) return false;
    const out = await run(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    return !!out?.trim();
  },

  async firstParentContains(cwd, branch, sha) {
    if (!isBranchName(branch) || !isSha(sha)) return null;
    // One walk of the first-parent line, membership by prefix so an
    // abbreviated `headSha` matches the full object names git prints. There is
    // no cheaper exact answer: `merge-base --is-ancestor` reports ancestry
    // through merged side branches, which is the very thing this must exclude.
    const out = await run(cwd, [
      "rev-list",
      "--first-parent",
      `refs/heads/${branch}`,
    ]);
    if (out === null) return null;
    const needle = sha.toLowerCase();
    for (const line of out.split("\n")) {
      const commit = line.trim().toLowerCase();
      if (commit && commit.startsWith(needle)) return true;
    }
    return false;
  },

  async firstParentHistory(cwd, branch, opts) {
    if (!isBranchName(branch)) return null;
    // NUL between records and US between the two header fields, so neither can
    // collide with a path. `-z` is deliberately *not* used here: it would make
    // git terminate its own format output and every filename with NUL too,
    // colliding with the record separator; RAW_PATHS keeps the shape and only
    // lifts the quoting that would otherwise mangle non-ASCII names.
    const args = [
      ...RAW_PATHS,
      "log",
      "--first-parent",
      "--name-only",
      "--no-renames",
      "--format=%x00%H%x1f%ct",
      ...(opts?.limit ? [`--max-count=${Math.max(1, Math.floor(opts.limit))}`] : []),
      `refs/heads/${branch}`,
      "--",
    ];
    const out = await run(cwd, args);
    if (out === null) return null;
    const commits: TrunkCommit[] = [];
    for (const record of out.split("\u0000")) {
      if (!record.trim()) continue;
      const [header, ...rest] = record.split("\n");
      const [sha, seconds] = header.split("\u001f");
      if (!sha) continue;
      const at = Number.parseInt(seconds ?? "", 10);
      commits.push({
        sha: sha.trim(),
        committedAt: Number.isFinite(at) ? at * 1000 : 0,
        files: splitPaths(rest.join("\n")),
      });
    }
    return commits;
  },

  async trackingRef(cwd, trunk) {
    return resolveTrackingRef(trunk, {
      async upstream() {
        // `%(upstream)` prints the configured ref even before its first fetch,
        // and a local branch (`refs/heads/…`) when the upstream remote is `.`;
        // only a remote-tracking ref is a Tracking ref, and `exists` checks
        // the rest.
        const out = await run(cwd, [
          "for-each-ref",
          "--format=%(upstream)",
          `refs/heads/${trunk}`,
        ]);
        const ref = out?.trim() ?? "";
        return ref.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : null;
      },
      async exists(ref) {
        const out = await run(cwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/${ref}`,
        ]);
        return !!out?.trim();
      },
    });
  },

  async lastFetchAt(cwd, trackingRef) {
    if (!trackingRef || !isBranchName(trackingRef)) return null;
    // `<remote>/<branch>`, split at the first slash: a remote name holds none
    // (REMOTE_PATTERN), a branch may. A ref this cannot split, or a remote git
    // does not know, skips straight to the reflog.
    const slash = trackingRef.indexOf("/");
    const remote = trackingRef.slice(0, Math.max(0, slash));
    const branch = trackingRef.slice(slash + 1);
    const [common, url, sha] = await Promise.all([
      gitCommonDir(cwd),
      // `get-url`, not `config remote.<name>.url`: it applies `insteadOf`
      // rewriting, and the rewritten URL is the one a fetch records.
      REMOTE_PATTERN.test(remote) ? run(cwd, ["remote", "get-url", remote]) : null,
      run(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${trackingRef}`]),
    ]);
    const remoteUrl = url?.split(/\r?\n/)[0]?.trim();
    const refSha = sha?.trim().toLowerCase();
    if (common && remoteUrl && refSha) {
      const fetchedAt = await newestTrackedFetch(common, {
        branch,
        url: fetchHeadUrl(remoteUrl),
        sha: refSha,
      });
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

  async compareWithTrackingRef(cwd, branch, opts) {
    if (!isBranchName(branch)) return null;
    const pinned = opts?.localSha;
    if (pinned !== undefined && !isSha(pinned)) return null;
    const tracking = await systemGit.trackingRef(cwd, branch);
    if (!tracking) return null;
    const local = pinned ?? `refs/heads/${branch}`;
    const remote = `refs/remotes/${tracking}`;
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
      systemGit.lastFetchAt(cwd, tracking),
    ]);
    if (trackingOnly === null || localOnly === null) return null;
    return { trackingRef: tracking, trackingOnly, localOnly, fetchedAt };
  },

  async originDefaultBranch(cwd) {
    const out = await run(cwd, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const value = out?.trim();
    if (!value) return null;
    const branch = value.startsWith("origin/")
      ? value.slice("origin/".length)
      : value;
    return isBranchName(branch) ? branch : null;
  },
};

/**
 * Fixture for {@link createFakeGit}. Every field defaults to the "no usable
 * git" answer (null), so a fake models exactly what the test declares.
 */
export type FakeGitFixture = {
  headSha?: string;
  /** Paths changed since any sha. Omit ⇒ no baseline (null). */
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
   * Omit ⇒ no usable history (null), like every other unset git answer.
   */
  trunkHistory?: TrunkCommit[];
  /**
   * Branch topology for the **Trunk** check (ADR-0040).
   *
   * Omit it and a fixture that declares a `headSha` models the ordinary repo —
   * checked out on `main`, HEAD sitting on its first-parent line — which is
   * what the tests that merely need *a* git repo mean. That default is scoped
   * to this one field: without a `headSha` there is still no usable git at
   * all, and every branch answer stays null. Set it to model a feature branch,
   * a detached HEAD, a differently-named trunk, or a missing ref.
   */
  trunk?: FakeTrunkFixture;
};

export type FakeTrunkFixture = {
  /** Trunk branch name. Default `"main"`. */
  name?: string;
  /** Local branches that exist. Default: just the trunk. */
  branches?: string[];
  /** What `refs/remotes/origin/HEAD` names. Default: the trunk; null = unset. */
  originDefault?: string | null;
  /** Checked-out branch. Default: the trunk. `"HEAD"` models a detached one. */
  branch?: string;
  /** Is `headSha` on the trunk's first-parent line? Default true. */
  headOnTrunk?: boolean;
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

/** The test adapter — the second adapter that makes this seam real. */
export function createFakeGit(fixture: FakeGitFixture = {}): GitPort {
  // Branch answers exist only for a fixture that declared a repo at all.
  const topology = fixture.headSha ? (fixture.trunk ?? {}) : null;
  const trunkName = topology?.name ?? "main";
  const branches = topology?.branches ?? [trunkName];
  // The real resolution order over the fixture's refs. Only the trunk carries
  // a modelled upstream; any other branch has none configured.
  const trackingRefOf = async (trunk: string): Promise<string | null> => {
    if (!topology) return null;
    const remoteRefs = topology.remoteRefs ?? [];
    return resolveTrackingRef(trunk, {
      upstream: async () => (trunk === trunkName ? (topology.upstream ?? null) : null),
      exists: async (ref) => remoteRefs.includes(ref),
    });
  };

  return {
    async headSha() {
      return fixture.headSha ?? null;
    },
    async changedFilesSince() {
      return fixture.changedFiles ? new Set(fixture.changedFiles.map(toPosixPath)) : null;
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
      return topology.branch ?? trunkName;
    },

    async localBranchExists(_cwd, branch) {
      if (!topology) return false;
      return branches.includes(branch);
    },

    async firstParentContains(_cwd, branch, sha) {
      if (!topology) return null;
      if (!branches.includes(branch)) return null;
      if ((topology.headOnTrunk ?? true) === false) return false;
      return sha.toLowerCase() === (fixture.headSha ?? "").toLowerCase();
    },

    async firstParentHistory(_cwd, branch, opts) {
      if (!fixture.trunkHistory) return null;
      if (!branches.includes(branch)) return null;
      return opts?.limit
        ? fixture.trunkHistory.slice(0, Math.max(1, Math.floor(opts.limit)))
        : [...fixture.trunkHistory];
    },

    async trackingRef(_cwd, trunk) {
      return trackingRefOf(trunk);
    },

    async lastFetchAt() {
      return topology?.fetchedAt ?? null;
    },

    async compareWithTrackingRef(_cwd, branch) {
      // Only the trunk carries modelled counts; any other branch answers as a
      // local-only branch does. A pinned `localSha` is accepted and ignored:
      // the fixture declares the counts, not the history.
      if (!topology || branch !== trunkName) return null;
      const tracking = await trackingRefOf(branch);
      if (!tracking) return null;
      return {
        trackingRef: tracking,
        trackingOnly: topology.tracking?.trackingOnly ?? 0,
        localOnly: topology.tracking?.localOnly ?? 0,
        fetchedAt: topology.fetchedAt ?? null,
      };
    },

    async originDefaultBranch() {
      if (!topology) return null;
      return topology.originDefault === undefined
        ? trunkName
        : topology.originDefault;
    },
  };
}
