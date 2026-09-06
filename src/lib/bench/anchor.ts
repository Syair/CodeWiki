/**
 * Anchoring a benchmark run to a commit (COD-205).
 *
 * A `git worktree` checkout of the anchor sha pins the source tree *and*
 * `.codewiki/` in one step, and pins them consistently: the wiki at that sha is
 * the wiki those sources actually had. Maintaining a separate wiki fixture
 * would reintroduce exactly the skew this avoids.
 *
 * This does not extend {@link GitPort}. That port is deliberately read-only and
 * degrades every failure to `null`; worktree creation mutates the repository
 * and must fail loudly, so it stays here, bounded to the two subcommands it
 * needs, behind the same argv discipline the port uses: `execFile` (no shell),
 * a shape-checked sha, and a timeout.
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { WIKI_DIR } from "@/lib/wiki/read";

const execFile = promisify(execFileCb);

const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 16 * 1024 * 1024;

/** Same guard the GitPort applies: hex-only admits no option token. */
const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

export class AnchorError extends Error {}

/** A checked-out commit, and the obligation to remove it again. */
export type Anchor = {
  /** Absolute path to the anchored source root. */
  root: string;
  /** Absolute path to `.codewiki/` inside that root. */
  wikiDir: string;
  /** The sha as git resolved it. */
  sha: string;
  /** Remove the worktree. Safe to call twice. */
  release(): Promise<void>;
};

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFile("git", args, {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new AnchorError(
      `git ${args[0]} failed: ${(e.stderr || e.message || "unknown error").trim()}`,
    );
  }
}

/**
 * Check `sha` out into a detached worktree under the OS temp directory.
 *
 * The caller owns {@link Anchor.release}; a leaked worktree stays registered in
 * the parent repo's metadata, so `git worktree list` accumulates entries that
 * outlive the process.
 */
export async function acquireAnchor(repoRoot: string, sha: string): Promise<Anchor> {
  if (!SHA_PATTERN.test(sha)) {
    throw new AnchorError(
      `anchor "${sha}" is not a hex git object name — refusing to pass it to git`,
    );
  }

  const parent = await mkdtemp(join(tmpdir(), "codewiki-anchor-"));
  // `worktree add` requires a path that does not yet exist.
  const root = join(parent, "tree");

  try {
    await git(repoRoot, ["worktree", "add", "--detach", root, sha]);
  } catch (err) {
    await rm(parent, { recursive: true, force: true });
    throw err;
  }

  let released = false;
  return {
    root,
    wikiDir: join(root, WIKI_DIR),
    sha,
    async release() {
      if (released) return;
      released = true;
      // Force: the benchmark may have written into the tree (a generated Page),
      // and a dirty worktree is refused by a plain remove.
      try {
        await git(repoRoot, ["worktree", "remove", "--force", root]);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
  };
}

/** Run `fn` against an anchored checkout, releasing it however `fn` ends. */
export async function withAnchor<T>(
  repoRoot: string,
  sha: string,
  fn: (anchor: Anchor) => Promise<T>,
): Promise<T> {
  const anchor = await acquireAnchor(repoRoot, sha);
  try {
    return await fn(anchor);
  } finally {
    await anchor.release();
  }
}
