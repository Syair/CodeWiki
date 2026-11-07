/**
 * Review's temporary worktrees and their recovery (ADR-0070 "Snapshot": the
 * worktrees are released on success, failure and cancellation). A process
 * that dies with a review open cannot release anything, and no exit hook runs
 * when a server is killed, so each worktree carries its owner's pid and the
 * next snapshot opened on the repository removes those whose owner is gone.
 */

import { execFile as execFileCb } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

/** Only directories with this prefix are ever swept: never a bench anchor, never a person's worktree. */
export const REVIEW_WORKTREE_PREFIX = "codewiki-review-";
/** A marker-less Review directory (killed mid-checkout) is left alone this long. */
const UNMARKED_GRACE_MS = 60 * 60_000;

export function reviewWorktreeOptions(): { prefix: string; marker: string } {
  return { prefix: REVIEW_WORKTREE_PREFIX, marker: JSON.stringify({ pid: process.pid, at: Date.now() }) };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFile("git", args, { cwd, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

/**
 * Remove the Review worktrees of `repo` whose owning process is no longer
 * running. Returns the directories removed. Best-effort per worktree: one that
 * cannot be removed is left for the next sweep.
 */
export async function sweepOrphanedReviewWorktrees(
  repo: string,
  opts: { isAlive?: (pid: number) => boolean; now?: number } = {},
): Promise<string[]> {
  const isAlive = opts.isAlive ?? processAlive;
  const now = opts.now ?? Date.now();
  const listed = (await git(repo, ["worktree", "list", "--porcelain"]))
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const removed: string[] = [];
  for (const tree of listed) {
    const parent = dirname(tree);
    if (basename(tree) !== "tree" || !basename(parent).startsWith(REVIEW_WORKTREE_PREFIX)) continue;
    const owner = await readFile(join(parent, "owner.json"), "utf8").then(
      (text) => (JSON.parse(text) as { pid?: unknown }).pid,
      () => undefined,
    );
    if (typeof owner === "number") {
      if (isAlive(owner)) continue;
    } else {
      const made = await stat(parent).then((s) => s.mtimeMs, () => now);
      if (now - made < UNMARKED_GRACE_MS) continue;
    }
    try {
      await git(repo, ["worktree", "remove", "--force", tree]);
    } catch {
      // Already gone from disk: prune below drops its registration.
    }
    await rm(parent, { recursive: true, force: true });
    removed.push(parent);
  }
  if (removed.length) await git(repo, ["worktree", "prune"]).catch(() => "");
  return removed;
}
