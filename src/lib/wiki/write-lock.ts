/**
 * The wiki write lock (ADR-0020): one writer per wiki dir, across processes.
 * It is `fs/cross-process-lock` at {@link wikiWriteLockDir} with the wiki's
 * policy; the lock's mechanics live there, once.
 *
 * Two entry points sit on the one lock, because they want different things
 * from a busy wiki:
 *
 *   - {@link withWikiWriteOrBusy} guards a read-decide-publish transaction
 *     (Page refresh and Revalidation publish, save-page, Reference repair, a
 *     batch commit). Its decision is only valid against the corpus it read
 *     under the lock, so a contended lock reports `busy` to the caller, which
 *     has a domain outcome for it, rather than queueing behind another
 *     transaction or proceeding on a stale read.
 *   - {@link withWikiWrite} is the seam every *mutation* goes through (Page
 *     write/delete, structural commit, Routing map rebuild). It covers the
 *     whole write → map-rebuild critical section, so a rebuild started before
 *     a Page landed cannot publish an `index.json` that omits it.
 *
 * Both are re-entrant: the paths nest several deep (`applyConsolidation` →
 * `applyMerge` → `commitStructuralChange` → `writePage`), and only the
 * outermost frame takes the lock.
 *
 * The lock lives under the machine-local `~/.codewiki/.locks/wiki/` rather than
 * in the wiki dir, so migrating the wiki dir cannot move a live lock away from
 * later writers.
 */

import {
  holdsCrossProcessLock,
  withCrossProcessLock,
  withCrossProcessLocks,
  type LockResult,
} from "@/lib/fs/cross-process-lock";
import { wikiWriteLockDir } from "./layout";

export type { LockResult };

/**
 * Today's holders are Publication transactions and structural commits: they
 * read, recapture evidence, write and rebuild the Routing map, which takes
 * milliseconds to seconds, and the Agent work feeding them runs before the
 * lease, never under it. Ten minutes is far past any of them, so only a holder
 * that cannot be probed (another host, a reused PID) ever ages out.
 */
const TTL_MS = 10 * 60_000;
/**
 * How long a transaction waits for the lock before it is busy. Also the wait
 * for a write whose content is decided from what it read under the lock (an
 * identity stamp): degrading that one after a plain write's short wait would
 * let two stampers each mint a different immutable id for the same Page.
 */
export const TRANSACTION_WAIT_MS = 8_000;
/**
 * How long a *write* waits before degrading to unlocked. Paid per top-level
 * write, not per operation (re-entrancy makes nested writes free), so a batch
 * of twenty writes behind a busy transaction pays it twenty times; that is why
 * it is short. It clears a plain Page write or Routing map rebuild many times
 * over, but not a long transaction (a large batch commit), which is the case
 * the degrade below exists for.
 */
const WRITE_WAIT_MS = 250;
const POLL_MS = 100;

/**
 * Test-only seam for deterministic stale-snapshot regressions: runs after a
 * top-level lease is entered and before its callback reads the corpus. Nested
 * frames do not invoke it, and production never sets it.
 */
let afterLockAcquireForTests: ((wikiDir: string) => void | Promise<void>) | null = null;

export function _setAfterLockAcquireForTests(
  hook: ((wikiDir: string) => void | Promise<void>) | null,
): void {
  afterLockAcquireForTests = hook;
}

/** `fn`, preceded at the top level only by the test seam. */
function entered<T>(wikiDir: string, fn: () => Promise<T>): () => Promise<T> {
  if (holdsCrossProcessLock(wikiWriteLockDir(wikiDir)) || !afterLockAcquireForTests) return fn;
  const hook = afterLockAcquireForTests;
  return async () => {
    await hook(wikiDir);
    return fn();
  };
}

/**
 * Run a read-decide-publish transaction holding the wiki write lock. Waits up
 * to `waitMs` for a contended lock, then gives up with `{ ok: false, reason:
 * "busy" }`. Released afterwards even if `fn` throws (the error propagates).
 */
export function withWikiWriteOrBusy<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<LockResult<T>> {
  return withCrossProcessLock(wikiWriteLockDir(wikiDir), entered(wikiDir, fn), {
    waitMs: opts.waitMs ?? TRANSACTION_WAIT_MS,
    ttlMs: TTL_MS,
    pollMs: POLL_MS,
    onBusy: "busy",
  });
}

/**
 * Run a wiki **mutation** under the lock.
 *
 * A write is never *failed* because the lock is busy: after the wait it warns
 * and proceeds unlocked. Throwing would discard work that already succeeded
 * (an Agent run, a user's authored Page) whenever a long transaction happened
 * to hold the lock. Proceeding risks the interleaving the lock prevents, whose
 * visible cost is a Routing map that omits this write until the next rebuild:
 * the Pages are the source of truth and the map is a rebuildable cache.
 */
export function withWikiWrite<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<T> {
  return withCrossProcessLock(wikiWriteLockDir(wikiDir), entered(wikiDir, fn), {
    waitMs: opts.waitMs ?? WRITE_WAIT_MS,
    ttlMs: TTL_MS,
    pollMs: POLL_MS,
    onBusy: {
      proceed: () =>
        console.warn(
          `codewiki: wiki write lock busy for ${wikiDir}; writing unlocked. ` +
            `A concurrent writer may publish a routing map that omits this write.`,
        ),
    },
  });
}

/**
 * One transaction lease over several wiki dirs: a migration holds both the
 * source and the destination while it moves bytes and persists the registry.
 */
export function withWikiWritesOrBusy<T>(
  wikiDirs: readonly string[],
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<LockResult<T>> {
  return withCrossProcessLocks(wikiDirs.map(wikiWriteLockDir), fn, {
    waitMs: opts.waitMs ?? TRANSACTION_WAIT_MS,
    ttlMs: TTL_MS,
    pollMs: POLL_MS,
  });
}
