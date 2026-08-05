/**
 * The GitPort — CodeWiki's one seam to git.
 *
 * Every feature that consults the target repo's history (drift detection's
 * changed-file baseline, catch-up's delta, repair's rename/`git show`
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

const execFile = promisify(execFileCb);

const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/** Frontmatter paths are posix-style; keep git output comparable. */
function posix(path: string): string {
  return path.replace(/\\/g, "/");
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
  /** Commits on HEAD since `sha` (exclusive); null on any git failure. */
  commitCountSince(cwd: string, sha: string): Promise<number | null>;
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
}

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

function splitPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map(posix);
}

/** The real adapter: spawns `git` in the target codebase. */
export const systemGit: GitPort = {
  async headSha(cwd) {
    const out = await run(cwd, ["rev-parse", "--short", "HEAD"]);
    return out?.trim() || null;
  },

  async changedFilesSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const out = await run(cwd, ["diff", "--name-only", sha]);
    return out === null ? null : new Set(splitPaths(out));
  },

  async dirtyFiles(cwd) {
    const out = await run(cwd, ["diff", "--name-only", "HEAD"]);
    return out === null ? null : splitPaths(out);
  },

  async commitCountSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const out = await run(cwd, ["rev-list", "--count", `${sha}..HEAD`]);
    if (out === null) return null;
    const n = parseInt(out.trim(), 10);
    return Number.isFinite(n) ? n : null;
  },

  async renamedFilesSince(cwd, sha) {
    if (!isSha(sha)) return null;
    const out = await run(cwd, ["diff", "--name-status", "--find-renames", sha]);
    if (out === null) return null;
    const map = new Map<string, string>();
    for (const line of out.split("\n")) {
      const m = /^R\d*\t([^\t]+)\t(.+)$/.exec(line.trim());
      if (m) map.set(posix(m[1]), posix(m[2]));
    }
    return map;
  },

  async showFileAtSha(cwd, sha, path) {
    if (!isSha(sha)) return null;
    return run(cwd, ["show", `${sha}:${posix(path)}`]);
  },

  async listFiles(cwd, opts) {
    const args = opts?.untracked
      ? ["ls-files", "--cached", "--others", "--exclude-standard"]
      : ["ls-files"];
    const out = await run(cwd, args);
    return out === null ? null : splitPaths(out);
  },

  async listFilesWithShas(cwd) {
    const [staged, modified] = await Promise.all([
      run(cwd, ["ls-files", "-s"]),
      // Worktree-vs-index divergence (unstaged edits and deletions): these
      // paths get a null sha so callers digest the working tree instead of
      // trusting an index blob the file no longer matches.
      run(cwd, ["ls-files", "-m"]),
    ]);
    if (staged === null || modified === null) return null;
    const divergent = new Set(splitPaths(modified));
    const map = new Map<string, string | null>();
    for (const raw of staged.split("\n")) {
      const m = /^\d+ ([0-9a-f]+) (\d+)\t(.+)$/.exec(raw.trim());
      if (!m) continue;
      const path = posix(m[3]);
      // Conflict stages (stage ≠ 0) carry several candidate blobs — none of
      // them is the working tree, so no sha is vouched for.
      if (m[2] !== "0" || divergent.has(path)) map.set(path, null);
      else if (!map.has(path)) map.set(path, m[1]);
    }
    return map;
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
  commitCount?: number;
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
};

/** The test adapter — the second adapter that makes this seam real. */
export function createFakeGit(fixture: FakeGitFixture = {}): GitPort {
  return {
    async headSha() {
      return fixture.headSha ?? null;
    },
    async changedFilesSince() {
      return fixture.changedFiles ? new Set(fixture.changedFiles.map(posix)) : null;
    },
    async dirtyFiles() {
      return fixture.dirtyFiles ? fixture.dirtyFiles.map(posix) : null;
    },
    async commitCountSince() {
      return fixture.commitCount ?? null;
    },
    async renamedFilesSince() {
      return fixture.renames ? new Map(Object.entries(fixture.renames)) : null;
    },
    async showFileAtSha(_cwd, sha, path) {
      return fixture.filesAtSha?.[`${sha}:${posix(path)}`] ?? null;
    },
    async listFiles(_cwd, opts) {
      if (!fixture.files) return null;
      return opts?.untracked
        ? [...fixture.files, ...(fixture.untrackedFiles ?? [])].map(posix)
        : fixture.files.map(posix);
    },
    async listFilesWithShas() {
      if (!fixture.fileShas) return null;
      return new Map(
        Object.entries(fixture.fileShas).map(([path, sha]) => [posix(path), sha]),
      );
    },
  };
}
