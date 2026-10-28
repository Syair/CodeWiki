import { stat } from "node:fs/promises";
import { dirname } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { acquireAnchor } from "@/lib/bench/anchor";
import { openReviewSnapshot } from "./snapshot";
import { commits, removeRepos, sessionRepo, SLOW, target } from "./test-repo";
import { REVIEW_WORKTREE_PREFIX, sweepOrphanedReviewWorktrees } from "./worktrees";

afterEach(removeRepos);

const exists = (path: string) => stat(path).then(() => true, () => false);
const owned = (pid: number) => ({ prefix: REVIEW_WORKTREE_PREFIX, marker: JSON.stringify({ pid, at: 0 }) });

describe("sweepOrphanedReviewWorktrees", () => {
  it(
    "removes the worktrees of a dead owner and keeps a live owner's, a bench anchor and the checkout",
    async () => {
      const r = await sessionRepo();
      const dead = await acquireAnchor(r.root, r.head, owned(111));
      const live = await acquireAnchor(r.root, r.head, owned(222));
      const bench = await acquireAnchor(r.root, r.head);
      try {
        const removed = await sweepOrphanedReviewWorktrees(r.root, { isAlive: (pid) => pid === 222 });
        expect(removed).toHaveLength(1);
        expect(await exists(dead.root)).toBe(false);
        expect(await exists(live.root)).toBe(true);
        expect(await exists(bench.root)).toBe(true);
        expect(await r.git("worktree", "list")).not.toContain(dirname(dead.root).split(/[\\/]/).pop());
        expect(await r.git("status", "--porcelain")).toBe("");
      } finally {
        // The sweep already removed the dead owner's tree.
        await Promise.all([live.release(), bench.release()]);
      }
    },
    SLOW,
  );

  it(
    "marks a snapshot's worktrees with this process, so a live server's review is never swept",
    async () => {
      const r = await sessionRepo();
      const open = await openReviewSnapshot(target(r.root), commits(r.before, r.head));
      try {
        expect(dirname(open.headRoot).split(/[\\/]/).pop()).toMatch(new RegExp(`^${REVIEW_WORKTREE_PREFIX}`));
        expect(await sweepOrphanedReviewWorktrees(r.root)).toEqual([]);
        expect(await exists(open.headRoot)).toBe(true);
      } finally {
        await open.release();
      }
    },
    SLOW,
  );
});
