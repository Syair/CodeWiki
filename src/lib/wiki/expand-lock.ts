/**
 * Global expand write-lock (ADR-0020).
 *
 * Expand is *retrieve-or-generate*. Two concurrent expands of the same concept
 * — say the human's UI and an external agent over the live endpoint — would
 * both miss dedup (`findDuplicate`) and both generate, silently duplicating a
 * page. A per-page lock can't prevent this: the page doesn't exist yet to lock.
 * So the whole critical section (dedup → generate → write → routing-map
 * rebuild) is guarded by one lock per `.codewiki/`, and the waiter re-checks
 * dedup after acquiring it.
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
 * Lock state lives under `.codewiki/.locks/`, already gitignored by the
 * `/.codewiki/.*` rule — runtime state, unlike the committed pages.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { expandLockDir, locksDir } from "./layout";

const META_FILE = "meta.json";

/** Longer than any real generation — the backstop for a holder we can't probe. */
const DEFAULT_TTL_MS = 10 * 60_000;
/** How long a contender waits for the lock before giving up as "busy". */
const DEFAULT_WAIT_MS = 8_000;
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
  // Ensure the `.locks` parent exists, then create the leaf *exclusively*
  // (recursive:false ⇒ EEXIST when another holder has it).
  await mkdir(locksDir(wikiDir), { recursive: true });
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

export type LockResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "busy" };

/**
 * Run `fn` while holding the global expand lock. Waits up to `waitMs` for a
 * contended lock, polling and breaking a stale holder, then gives up with
 * `{ ok: false, reason: "busy" }`. The lock is always released afterwards,
 * even if `fn` throws (the error propagates).
 */
export async function withExpandLock<T>(
  wikiDir: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number; ttlMs?: number } = {},
): Promise<LockResult<T>> {
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const deadline = Date.now() + waitMs;

  let token = await acquireExpandLock(wikiDir, { ttlMs });
  while (token === null && Date.now() < deadline) {
    await sleep(POLL_MS);
    token = await acquireExpandLock(wikiDir, { ttlMs });
  }
  if (token === null) return { ok: false, reason: "busy" };

  try {
    return { ok: true, value: await fn() };
  } finally {
    await releaseExpandLock(wikiDir, token);
  }
}
