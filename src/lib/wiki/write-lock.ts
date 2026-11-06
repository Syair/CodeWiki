/**
 * The wiki write lock (ADR-0020): one writer per wiki dir, across processes.
 * It is `fs/cross-process-lock` at {@link wikiWriteLockDir} with the wiki's
 * policy; the lock's mechanics live there, once.
 *
 * Three entry points sit on the one lock, because they want different
 * things from a busy wiki:
 *
 *   - {@link withWikiWriteOrBusy} guards a read-decide-publish transaction
 *     (Page refresh and Revalidation publish, save-page, Reference repair, a
 *     batch commit). Its decision is only valid against the corpus it read
 *     under the lock, so a contended lock reports `busy` to the caller, which
 *     has a domain outcome for it, rather than queueing behind another
 *     transaction or proceeding on a stale read.
 *   - {@link withWikiWrite} is the seam every *mutation* goes through (a
 *     Publication transaction, a structural change, an identity stamp). Each
 *     decides what to write from what it read under the lock, so it waits as
 *     long as a transaction before degrading: degraded early, its read and its
 *     write race the holder it gave up on.
 *   - {@link withWikiCacheWrite} is the Routing map rebuild alone. Its bytes
 *     are a function of the Pages on disk and the next rebuild heals a stale
 *     one, so it degrades after a short wait rather than hold a reader up.
 *
  * Both are re-entrant: the paths nest several deep (`applyConsolidation` →
 * `applyMerge` → `withStructuralChange` → the transaction's commit), and only the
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
 * How long a transaction waits for the lock before it is busy, and how long a
 * mutation waits before it degrades to unlocked. Every mutation decides what
 * it writes from what it read under the lock (a Page's prior, a free slug, the
 * corpus a structural change or an identity stamp is computed from), so
 * degrading it after a short wait would let two writers act on the same read:
 * two stampers each minting a different immutable id for one Page, or a
 * change landing over bytes it never saw.
 */
export const TRANSACTION_WAIT_MS = 8_000;
/**
 * How long a Routing map rebuild waits before degrading to unlocked. Short,
 * because a persisting reader pays it: the rebuild decides nothing a later
 * rebuild cannot redo, so a map that omits a concurrent write is healed by
 * that write's own rebuild.
 */
const CACHE_WRITE_WAIT_MS = 250;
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
 * to hold the lock. Proceeding risks the interleaving the lock prevents, which
 * is why the wait is a transaction's and why Publication re-reads every prior
 * before it writes: what is left is a Routing map that omits this write until
 * the next rebuild, and the Pages are the source of truth.
 */
export function withWikiWrite<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<T> {
  return degradingLock(wikiDir, fn, opts.waitMs ?? TRANSACTION_WAIT_MS);
}

/**
 * Run a Routing map rebuild under the lock, degrading after a short wait. Only
 * for a write whose bytes derive from the Pages on disk and that the next
 * rebuild redoes; anything decided from a read takes {@link withWikiWrite}.
 */
export function withWikiCacheWrite<T>(wikiDir: string, fn: () => Promise<T>): Promise<T> {
  return degradingLock(wikiDir, fn, CACHE_WRITE_WAIT_MS);
}

function degradingLock<T>(wikiDir: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  return withCrossProcessLock(wikiWriteLockDir(wikiDir), entered(wikiDir, fn), {
    waitMs,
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
