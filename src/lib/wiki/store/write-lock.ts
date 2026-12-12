/**
 * The wiki write lock: one writer per wiki dir, across processes.
 * It is `fs/cross-process-lock` at {@link wikiWriteLockDir} with the wiki's
 * policy; the lock's mechanics live there, once.
 *
 * Four entry points sit on the one lock, because they want different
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
 *     decides from what it read under the lock. Contention throws a
 *     recoverable busy refusal before entering the mutation.
 *   - {@link withPreparedWikiWrite} keeps completed Agent work pending while
 *     waiting for the lease. Only lock acquisition is retried.
 *   - {@link withWikiCacheWrite} is the Routing map rebuild alone. Its bytes
 *     are a function of the Pages on disk and the next rebuild heals a stale
 *     one, so it degrades after a short wait rather than hold a reader up.
 *
 * All four are re-entrant: the paths nest several deep (`applyConsolidation` →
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
import { OperationError } from "@/lib/outcome";
import { verifyCheckout } from "./checkout-guard";

/**
 * Today's holders are Publication transactions and structural commits: they
 * read, recapture evidence, write and rebuild the Routing map, which takes
 * milliseconds to seconds, and the Agent work feeding them runs before the
 * lease, never under it. Ten minutes is far past any of them, so only a holder
 * that cannot be probed (another host, a reused PID) ever ages out.
 */
const TTL_MS = 10 * 60_000;
/**
 * A mutation and a transaction both refuse to enter after this wait.
 */
const TRANSACTION_WAIT_MS = 8_000;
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

/** Re-resolve after waiting for a lease, before reading or mutating its corpus. */
function entered<T>(wikiDir: string, fn: () => Promise<T>): () => Promise<T> {
  if (holdsCrossProcessLock(wikiWriteLockDir(wikiDir))) return fn;
  const hook = afterLockAcquireForTests;
  return async () => {
    await hook?.(wikiDir);
    await verifyCheckout();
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
  opts: { waitMs?: number; signal?: AbortSignal } = {},
): Promise<LockResult<T>> {
  return withCrossProcessLock(wikiWriteLockDir(wikiDir), entered(wikiDir, fn), {
    signal: opts.signal,
    waitMs: opts.waitMs ?? TRANSACTION_WAIT_MS,
    ttlMs: TTL_MS,
    pollMs: POLL_MS,
    onBusy: "busy",
  });
}

/**
 * A wiki mutation must acquire a lease even for a single metadata stamp.
 */
export async function withWikiWrite<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<T> {
  const locked = await withWikiWriteOrBusy(wikiDir, fn, opts);
  if (!locked.ok) throw new OperationError("busy", "Another wiki write is in progress. Nothing changed. Try again shortly.");
  return locked.value;
}

/**
 * Retain already generated candidates in their owning run. A busy result
 * means the callback never started, so it is safe to wait for another lease.
 * The callback rechecks its prior and evidence under that lease, exactly once.
 * Never retry an exception or a partial publication.
 */
export async function withPreparedWikiWrite<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { signal?: AbortSignal; waitMs?: number; onBusy?: () => void } = {},
): Promise<LockResult<T>> {
  const deadline = Date.now() + TTL_MS;
  const publish = () => {
    // Cancellation may land during checkout verification after acquiring the
    // lease. Once publication starts, let it finish and report its real result.
    opts.signal?.throwIfAborted();
    return fn();
  };
  for (;;) {
    const result = await withWikiWriteOrBusy(wikiDir, publish, opts);
    if (result.ok || Date.now() >= deadline) return result;
    opts.onBusy?.();
  }
}

/**
 * Run a Routing map rebuild under the lock, degrading after a short wait. Only
 * for a write whose bytes derive from the Pages on disk and that the next
 * rebuild redoes; anything decided from a read takes {@link withWikiWrite}.
 */
export function withWikiCacheWrite<T>(wikiDir: string, fn: () => Promise<T>): Promise<T> {
  return withCrossProcessLock(wikiWriteLockDir(wikiDir), entered(wikiDir, fn), {
    waitMs: CACHE_WRITE_WAIT_MS,
    ttlMs: TTL_MS,
    pollMs: POLL_MS,
    onBusy: {
      proceed: () =>
        console.warn(
          `codewiki: wiki write lock busy for ${wikiDir}. Rebuilding the disposable routing map without a lease.`,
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
