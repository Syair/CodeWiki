/**
 * The global wiki write-lock (ADR-0020) — one writer per `.codewiki/`.
 *
 * Two entry points sit on the same lock, because they want different things
 * from a busy wiki:
 *
 *   - {@link withExpandLock} guards *expand*, which is retrieve-or-generate.
 *     Two concurrent expands of the same concept — say the human's UI and an
 *     external agent over the live endpoint — would both miss dedup
 *     (`findDuplicate`) and both generate, silently duplicating a page. A
 *     per-page lock can't prevent this: the page doesn't exist yet to lock. So
 *     the whole critical section (dedup → generate → write → routing-map
 *     rebuild) is held, the waiter re-checks dedup after acquiring, and a
 *     contended lock reports `busy` rather than queueing behind a generation.
 *   - {@link withWikiWrite} is the seam every *mutation* goes through — page
 *     write/delete, structural commit, routing-map rebuild. It covers the whole
 *     write → map-rebuild critical section so a rebuild started before a page
 *     landed cannot publish an `index.json` that omits it.
 *
 * Both are **re-entrant**, keyed by resolved wiki dir: the write paths nest (a
 * route takes the lock, then calls a service that writes), and a directory lock
 * re-acquired by its own holder would block against itself.
 *
 * The lock is a `mkdir` directory: directory creation is atomically exclusive
 * across processes on every platform (the MCP server and the web server are
 * *separate* processes, so an in-memory mutex won't do). A `meta.json` records
 * the holder so a crashed holder's lock can be broken:
 *   - same host + dead PID  ⇒ stale (the common crash case, detected instantly)
 *   - older than a generous TTL ⇒ stale (cross-host / PID-reuse backstop)
 *
 * Breaking a stale lock is the one part that isn't a single atomic syscall, so
 * it is fenced by an *ownership token*: `meta.json` carries a per-acquisition
 * uuid, the breaker moves the doomed directory aside with a `rename` (only one
 * of two simultaneous breakers can win that), an acquirer reads its own meta
 * back to confirm nobody recreated the lock underneath it, and
 * {@link releaseExpandLock} refuses to remove a lock whose meta no longer names
 * its token. Without the token a TTL-broken holder deletes the *new* holder's
 * lock on the way out, and two breakers can both believe they hold it.
 *
 * Expand/write lock state lives under the machine-local
 * `~/.codewiki/.locks/wiki/<identity>/expand` path. Keeping this lease outside
 * the wiki directory means migration cannot move a live lock away from later
 * writers; other runtime state remains under `.codewiki/.locks/`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandLockDir } from "./layout";

const META_FILE = "meta.json";

/** Longer than any real generation — the backstop for a holder we can't probe. */
const DEFAULT_TTL_MS = 10 * 60_000;
/** How long a contender waits for the lock before giving up as "busy". */
const DEFAULT_WAIT_MS = 8_000;
/**
 * How long a *write* waits before degrading to unlocked. Deliberately much
 * shorter than {@link DEFAULT_WAIT_MS}, because the two possible holders split
 * cleanly: another write holds for single-digit milliseconds (a few poll
 * intervals clear it many times over), while an expand generation holds for
 * minutes (no bounded wait clears it). So a longer wait buys nothing against
 * the first case and only adds latency before the degrade against the second.
 *
 * It has to stay short for a second reason: this is paid *per top-level write*,
 * not once per operation. Re-entrancy makes nested writes free, but a batch
 * generating twenty pages while an expand holds the lock pays it twenty times.
 */
const DEFAULT_WRITE_WAIT_MS = 250;
const POLL_MS = 100;

type LockMeta = { pid: number; host: string; startedAt: number; token?: string };

function metaPath(wikiDir: string): string {
  return join(expandLockDir(wikiDir), META_FILE);
}

/** True if `pid` names a live process on this host. EPERM ⇒ alive but not ours. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readMeta(wikiDir: string): Promise<LockMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(metaPath(wikiDir), "utf8")) as LockMeta;
    if (typeof parsed?.pid === "number" && typeof parsed?.startedAt === "number") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/** Whether the holder described by `meta` (or, absent meta, `mtimeMs`) has aged out. */
function isStale(meta: LockMeta | null, mtimeMs: number, ttlMs: number, now: number): boolean {
  // No/corrupt meta — fall back to the directory's own age.
  if (!meta) return now - mtimeMs > ttlMs;
  if (meta.host === hostname() && !pidAlive(meta.pid)) return true;
  return now - meta.startedAt > ttlMs;
}

/** Break the lock if its holder is dead (same host) or it has aged out (TTL). */
async function breakIfStale(wikiDir: string, ttlMs: number, now: number): Promise<void> {
  const dir = expandLockDir(wikiDir);
  const dirStat = await stat(dir).catch(() => null);
  if (!dirStat) return; // not held
  const meta = await readMeta(wikiDir);
  if (!isStale(meta, dirStat.mtimeMs, ttlMs, now)) return;

  // Re-read the holder token immediately before acting: deciding "stale" took
  // several awaits, and the lock may have been broken and re-acquired by
  // someone else in the meantime — that fresh holder must not be evicted.
  const current = await readMeta(wikiDir);
  if (current?.token !== meta?.token) return;

  // Move the doomed lock aside rather than `rm`-ing it in place. `rename` of a
  // directory is atomically exclusive, so of two contenders that both decided
  // "stale" only one takes it; the loser gets ENOENT and re-contends on the
  // winner's fresh lock instead of deleting it.
  const doomed = `${dir}.broken-${randomUUID()}`;
  try {
    await rename(dir, doomed);
  } catch {
    return; // already broken by another contender, or vanished under us
  }
  console.warn(
    `codewiki: breaking stale expand lock (pid ${meta?.pid ?? "?"}, host ${meta?.host ?? "?"})`,
  );
  await rm(doomed, { recursive: true, force: true }).catch(() => {});
}

/**
 * One non-blocking acquisition attempt: break a stale lock, then atomically
 * create the lock directory. Returns our ownership token when the lock is now
 * held by us, else null — pass that token to {@link releaseExpandLock}, which
 * needs it to tell "my lock" from "the lock that replaced mine". Exported for
 * tests; callers should prefer {@link withExpandLock}.
 */
export async function acquireExpandLock(
  wikiDir: string,
  opts: { ttlMs?: number; now?: number } = {},
): Promise<string | null> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  // Ensure the external lock parent exists, then create the leaf *exclusively*
  // (recursive:false ⇒ EEXIST when another holder has it).
  await mkdir(dirname(expandLockDir(wikiDir)), { recursive: true });
  const create = async (): Promise<boolean> => {
    try {
      await mkdir(expandLockDir(wikiDir));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };
  if (await create()) return claim(wikiDir, now);
  await breakIfStale(wikiDir, ttlMs, now);
  if (await create()) return claim(wikiDir, now);
  return null;
}

/**
 * Whether {@link acquireExpandLock} succeeded — for callers that only need to
 * hold or probe the lock and will force-release it. Anything that must release
 * *safely* needs the token, so it should use `acquireExpandLock` directly.
 */
export async function tryAcquireExpandLock(
  wikiDir: string,
  opts: { ttlMs?: number; now?: number } = {},
): Promise<boolean> {
  return (await acquireExpandLock(wikiDir, opts)) !== null;
}

/**
 * Stamp our ownership on a just-created lock directory and confirm it stuck.
 * The read-back is the fence: if a contender broke and recreated the lock
 * between our `mkdir` and this write, `meta.json` names their token, not ours,
 * and we did not get the lock after all.
 */
async function claim(wikiDir: string, now: number): Promise<string | null> {
  const token = randomUUID();
  const meta: LockMeta = { pid: process.pid, host: hostname(), startedAt: now, token };
  try {
    await writeFile(metaPath(wikiDir), JSON.stringify(meta), "utf8");
  } catch {
    return null; // the directory was moved aside under us
  }
  const confirmed = await readMeta(wikiDir);
  return confirmed?.token === token ? token : null;
}

/**
 * Release a held lock. Pass the token {@link tryAcquireExpandLock} returned:
 * a holder whose lock was TTL-broken mid-run must not delete the *new* holder's
 * lock on its way out, so the removal is skipped unless `meta.json` still names
 * that token. Omitting the token forces the removal (test/cleanup path).
 * Safe to call even if already gone.
 */
export async function releaseExpandLock(wikiDir: string, token?: string): Promise<void> {
  if (token !== undefined) {
    const meta = await readMeta(wikiDir);
    if (meta?.token !== token) return; // broken and re-acquired — not ours to remove
  }
  await rm(expandLockDir(wikiDir), { recursive: true, force: true }).catch(() => {});
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The wiki dirs whose lock the *current async call chain* holds. The lock is a
 * directory, so a holder that acquired it again would EEXIST against itself and
 * wait out the whole deadline — and these paths genuinely nest (a route takes
 * the lock, then calls a service that writes, whose `writePage` takes it too).
 * AsyncLocalStorage scopes the record to the one chain that holds it, so a
 * *concurrent* caller in the same process still contends normally instead of
 * inheriting someone else's ownership.
 */
const heldDirs = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Test-only seam for deterministic stale-snapshot regressions. A hook runs
 * after a top-level lease is acquired and before its callback reads the
 * corpus; nested/re-entrant writes do not invoke it. Production callers do
 * not set this value, so the normal lock path has no extra work.
 */
let afterLockAcquireForTests:
  | ((wikiDir: string) => void | Promise<void>)
  | null = null;

export function _setAfterLockAcquireForTests(
  hook: ((wikiDir: string) => void | Promise<void>) | null,
): void {
  afterLockAcquireForTests = hook;
}

/** Locks are per `.codewiki/`; resolve so `./x` and `x` are one key. */
function lockKey(wikiDir: string): string {
  return resolve(wikiDir);
}

/** Whether this async call chain already holds `wikiDir`'s lock. */
function holdsLock(wikiDir: string): boolean {
  return heldDirs.getStore()?.has(lockKey(wikiDir)) ?? false;
}

/** Run `fn` in a context that records `wikiDir` as held by this chain. */
function runHolding<T>(wikiDir: string, fn: () => Promise<T>): Promise<T> {
  const next = new Set(heldDirs.getStore() ?? []);
  next.add(lockKey(wikiDir));
  return heldDirs.run(next, fn);
}

/** Poll for the lock until `waitMs` runs out. Returns the token, or null. */
async function acquireWithin(
  wikiDir: string,
  waitMs: number,
  ttlMs: number,
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  let token = await acquireExpandLock(wikiDir, { ttlMs });
  while (token === null && Date.now() < deadline) {
    await sleep(POLL_MS);
    token = await acquireExpandLock(wikiDir, { ttlMs });
  }
  return token;
}

export type LockResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "busy" };

/**
 * Acquire one lease for a set of wiki directories.  Migrations hold both the
 * source and destination leases while moving bytes and persisting the
 * registry; sorting by resolved path gives every multi-directory operation
 * one global order and prevents two cross-project migrations from deadlocking.
 */
export async function withExpandLocks<T>(
  wikiDirs: readonly string[],
  fn: () => Promise<T>,
  opts: { waitMs?: number; ttlMs?: number } = {},
): Promise<LockResult<T>> {
  const dirs = [...new Set(wikiDirs.map((dir) => resolve(dir)))].sort();
  const run = async (index: number): Promise<LockResult<T>> => {
    if (index >= dirs.length) return { ok: true, value: await fn() };
    try {
      const result = await withExpandLock(
        dirs[index],
        async () => {
          const nested = await run(index + 1);
          if (!nested.ok) throw new BusyLockError();
          return nested.value;
        },
        opts,
      );
      return result;
    } catch (error) {
      if (error instanceof BusyLockError) return { ok: false, reason: "busy" };
      throw error;
    }
  };
  return run(0);
}

class BusyLockError extends Error {
  constructor() {
    super("busy");
  }
}

/**
 * Run `fn` while holding the global wiki lock. Waits up to `waitMs` for a
 * contended lock, polling and breaking a stale holder, then gives up with
 * `{ ok: false, reason: "busy" }`. The lock is always released afterwards,
 * even if `fn` throws (the error propagates).
 *
 * Re-entrant: when this call chain already holds the lock, `fn` runs directly
 * and the lock is neither re-acquired nor released early.
 */
export async function withExpandLock<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number; ttlMs?: number } = {},
): Promise<LockResult<T>> {
  if (holdsLock(wikiDir)) return { ok: true, value: await fn() };

  const token = await acquireWithin(
    wikiDir,
    opts.waitMs ?? DEFAULT_WAIT_MS,
    opts.ttlMs ?? DEFAULT_TTL_MS,
  );
  if (token === null) return { ok: false, reason: "busy" };

  try {
    return {
      ok: true,
      value: await runHolding(wikiDir, async () => {
        await afterLockAcquireForTests?.(wikiDir);
        return fn();
      }),
    };
  } finally {
    await releaseExpandLock(wikiDir, token);
  }
}

/**
 * Run a wiki **mutation** under the lock — the seam `writePage`, `deletePage`,
 * `writeRoutingMap` and every structural op go through, so that a whole
 * write → routing-map-rebuild critical section is one writer's.
 *
 * Re-entrant like {@link withExpandLock}, and for the same reason: these paths
 * nest several deep (`applyConsolidation` → `applyMerge` →
 * `commitStructuralChange` → `writePage`), and only the outermost frame
 * actually takes the lock.
 *
 * A write is never *failed* because the lock is busy. After `waitMs` it warns
 * and proceeds unlocked, which is exactly what every one of these paths did
 * before the seam existed. The alternative — throwing — would discard an agent
 * run that already succeeded whenever a long expand generation happened to hold
 * the lock, which is a worse outcome than the interleaving the lock prevents.
 * `fn`'s errors always propagate; the lock is released either way.
 */
export async function withWikiWrite<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number; ttlMs?: number } = {},
): Promise<T> {
  if (holdsLock(wikiDir)) return fn();

  const token = await acquireWithin(
    wikiDir,
    opts.waitMs ?? DEFAULT_WRITE_WAIT_MS,
    opts.ttlMs ?? DEFAULT_TTL_MS,
  );
  if (token === null) {
    console.warn(
      `codewiki: wiki write lock busy for ${wikiDir}; writing unlocked. ` +
        `A concurrent writer may publish a routing map that omits this write.`,
    );
    // Still marked as held for the nested frames: the wait has already been
    // paid once, and re-paying it per inner write would multiply the stall.
    return runHolding(wikiDir, fn);
  }

  try {
    return await runHolding(wikiDir, async () => {
      await afterLockAcquireForTests?.(wikiDir);
      return fn();
    });
  } finally {
    await releaseExpandLock(wikiDir, token);
  }
}
