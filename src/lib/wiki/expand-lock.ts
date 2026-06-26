/**
 * Global expand write-lock (ADR-0020).
 *
 * Expand is *retrieve-or-generate*. Two concurrent expands of the same concept
 * — say the human's UI and an external agent over the live endpoint — would
 * both miss dedup (`findCoverage`) and both generate, silently duplicating a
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
 * Lock state lives under `.codewiki/.locks/`, already gitignored by the
 * `/.codewiki/.*` rule — runtime state, unlike the committed pages.
 */

import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

const LOCK_DIR = ".locks/expand";
const META_FILE = "meta.json";

/** Longer than any real generation — the backstop for a holder we can't probe. */
const DEFAULT_TTL_MS = 10 * 60_000;
/** How long a contender waits for the lock before giving up as "busy". */
const DEFAULT_WAIT_MS = 8_000;
const POLL_MS = 100;

type LockMeta = { pid: number; host: string; startedAt: number };

function lockPath(wikiDir: string): string {
  return join(wikiDir, LOCK_DIR);
}
function metaPath(wikiDir: string): string {
  return join(lockPath(wikiDir), META_FILE);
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

/** Break the lock if its holder is dead (same host) or it has aged out (TTL). */
async function breakIfStale(wikiDir: string, ttlMs: number, now: number): Promise<void> {
  const dirStat = await stat(lockPath(wikiDir)).catch(() => null);
  if (!dirStat) return; // not held
  const meta = await readMeta(wikiDir);

  let stale: boolean;
  if (!meta) {
    // No/corrupt meta — fall back to the directory's own age.
    stale = now - dirStat.mtimeMs > ttlMs;
  } else if (meta.host === hostname() && !pidAlive(meta.pid)) {
    stale = true;
  } else {
    stale = now - meta.startedAt > ttlMs;
  }

  if (stale) {
    console.warn(
      `codewiki: breaking stale expand lock (pid ${meta?.pid ?? "?"}, host ${meta?.host ?? "?"})`,
    );
    await rm(lockPath(wikiDir), { recursive: true, force: true });
  }
}

/**
 * One non-blocking acquisition attempt: break a stale lock, then atomically
 * create the lock directory. Returns whether the lock is now held by us.
 * Exported for tests; callers should prefer {@link withExpandLock}.
 */
export async function tryAcquireExpandLock(
  wikiDir: string,
  opts: { ttlMs?: number; now?: number } = {},
): Promise<boolean> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  // Ensure the `.locks` parent exists, then create the leaf *exclusively*
  // (recursive:false ⇒ EEXIST when another holder has it).
  await mkdir(join(wikiDir, ".locks"), { recursive: true });
  const create = async (): Promise<boolean> => {
    try {
      await mkdir(lockPath(wikiDir));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };
  if (await create()) {
    await writeAcquiredMeta(wikiDir, now);
    return true;
  }
  await breakIfStale(wikiDir, ttlMs, now);
  if (await create()) {
    await writeAcquiredMeta(wikiDir, now);
    return true;
  }
  return false;
}

async function writeAcquiredMeta(wikiDir: string, now: number): Promise<void> {
  const meta: LockMeta = { pid: process.pid, host: hostname(), startedAt: now };
  await writeFile(metaPath(wikiDir), JSON.stringify(meta), "utf8");
}

/** Release a held lock. Safe to call even if already gone. */
export async function releaseExpandLock(wikiDir: string): Promise<void> {
  await rm(lockPath(wikiDir), { recursive: true, force: true }).catch(() => {});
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

  let held = await tryAcquireExpandLock(wikiDir, { ttlMs });
  while (!held && Date.now() < deadline) {
    await sleep(POLL_MS);
    held = await tryAcquireExpandLock(wikiDir, { ttlMs });
  }
  if (!held) return { ok: false, reason: "busy" };

  try {
    return { ok: true, value: await fn() };
  } finally {
    await releaseExpandLock(wikiDir);
  }
}
