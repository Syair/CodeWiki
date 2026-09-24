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
   * Local `refs/heads/<branch>` against its remote-tracking ref
   * `refs/remotes/origin/<branch>`, counted along each side's first-parent
   * line — the same line Lag counts on, so the numbers speak its units.
   *
   * An annotation, never an input: CodeWiki does not fetch (ADR-0040), so the
   * tracking ref is exactly as the last `git fetch` left it, and Lag still
   * counts against the local ref. What this buys is an explanation when two
   * clones of one wiki report different Lag. Null when there is no tracking
   * ref (no `origin`, never fetched, a local-only trunk) or git cannot answer.
   *
   * `localSha` pins the local side to the tip a Lag walk already read. Without
   * it the local ref is resolved again at call time, and a commit or pull
   * landing in between would describe a different commit from the one the
   * Lag figures name (the second-probe hazard `WikiLagMeasurement` avoids).
   * A `localSha` that is not a sha answers null rather than reaching argv.
   */
  compareWithOrigin(
    cwd: string,
    branch: string,
    opts?: { localSha?: string },
  ): Promise<OriginComparison | null>;
}

/**
 * Local trunk vs its remote-tracking ref, as of the last fetch. Two one-sided
 * counts rather than one signed delta, because a diverged clone has both.
 */
export type OriginComparison = {
  /** The tracking ref compared against, without `refs/remotes/`: `origin/main`. */
  remoteRef: string;
  /** First-parent commits on the tracking ref that the local branch lacks. */
  originOnly: number;
  /** First-parent commits on the local branch that the tracking ref lacks. */
  localOnly: number;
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

  async compareWithOrigin(cwd, branch, opts) {
    if (!isBranchName(branch)) return null;
    const pinned = opts?.localSha;
    if (pinned !== undefined && !isSha(pinned)) return null;
    const local = pinned ?? `refs/heads/${branch}`;
    const remote = `refs/remotes/origin/${branch}`;
    // `--first-parent` walks only the included tip's first-parent line (Lag's
    // units: a merged PR is one commit); the excluded side is subtracted by
    // full reachability, git's default, so nothing both refs already hold ever
    // counts. The trailing `--` makes a missing tracking ref an "unknown
    // revision" failure (null) instead of being retried as a path.
    const count = async (range: string): Promise<number | null> => {
      const out = await run(cwd, ["rev-list", "--first-parent", "--count", range, "--"]);
      const n = Number.parseInt(out?.trim() ?? "", 10);
      return Number.isInteger(n) && n >= 0 ? n : null;
    };
    const [originOnly, localOnly] = await Promise.all([
      count(`${local}..${remote}`),
      count(`${remote}..${local}`),
    ]);
    if (originOnly === null || localOnly === null) return null;
    return { remoteRef: `origin/${branch}`, originOnly, localOnly };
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
   * The trunk against `origin/<trunk>` as of the last fetch. Default null: no
   * tracking ref, so a test that does not declare one gets no annotation.
   */
  origin?: Omit<OriginComparison, "remoteRef"> | null;
};

/** The test adapter — the second adapter that makes this seam real. */
export function createFakeGit(fixture: FakeGitFixture = {}): GitPort {
  // Branch answers exist only for a fixture that declared a repo at all.
  const topology = fixture.headSha ? (fixture.trunk ?? {}) : null;
  const trunkName = topology?.name ?? "main";
  const branches = topology?.branches ?? [trunkName];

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

    async compareWithOrigin(_cwd, branch) {
      // Only the trunk carries a modelled tracking ref; any other branch
      // answers as a local-only branch does. A pinned `localSha` is accepted
      // and ignored: the fixture declares the counts, not the history.
      if (!topology?.origin || branch !== trunkName) return null;
      return { remoteRef: `origin/${branch}`, ...topology.origin };
    },

    async originDefaultBranch() {
      if (!topology) return null;
      return topology.originDefault === undefined
        ? trunkName
        : topology.originDefault;
    },
  };
}
