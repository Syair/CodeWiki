/**
 * The one cross-process lock: an exclusive directory, because `mkdir` is
 * atomically exclusive across processes on every platform (the MCP server, the
 * web server and the CLI are *separate* processes, so an in-memory mutex won't
 * do). Every lease in CodeWiki is this lock under a different directory and
 * policy: the machine-local registry, credentials and decisions, the Planning
 * backlog, and the wiki write lock (`wiki/store/write-lock.ts`).
 *
 * A `meta.json` records the holder so a crashed holder's lock can be broken:
 *   - same host + dead PID  ⇒ stale (the common crash case, detected at once)
 *   - older than the TTL     ⇒ stale (cross-host / PID-reuse backstop)
 * The TTL is therefore a policy each lease must choose longer than its longest
 * live holder: past it, a holder on another host is presumed dead.
 * Machine-local Workspace leases use verified process death instead of age.
 *
 * Breaking a stale lock is the one part that isn't a single atomic syscall, so
 * it is fenced by an *ownership token*: `meta.json` carries a per-acquisition
 * uuid, the breaker moves the doomed directory aside with a `rename` (only one
 * of two simultaneous breakers can win that), an acquirer reads its own meta
 * back to confirm nobody recreated the lock underneath it, and a release
 * refuses to remove a lock whose meta no longer names its token. Without the
 * token a TTL-broken holder deletes the *new* holder's lock on the way out,
 * and two breakers can both believe they hold it.
 *
 * Leases are **re-entrant**, keyed by resolved lock directory: write paths nest
 * (a route takes the lock, then calls a service that writes), and a directory
 * lock re-acquired by its own holder would wait out its deadline against
 * itself. AsyncLocalStorage scopes the record to the one async call chain that
 * holds it, so a *concurrent* caller in the same process still contends.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

const META_FILE = "meta.json";
const DEFAULT_WAIT_MS = 10_000;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_POLL_MS = 25;

/** `token` is absent only in a meta file forged by hand; it then fences nothing. */
type LockMeta = { pid: number; host?: string; startedAt: number; token?: string; machineLocal?: true };

export type LockResult<T> = { ok: true; value: T } | { ok: false; reason: "busy" };

type CrossProcessLockOptions = {
  /** How long a contender polls for a held lock before it is busy. */
  waitMs?: number;
  /** Age past which a holder that cannot be probed is presumed dead. */
  ttlMs?: number;
  pollMs?: number;
  /** Recover only a verified dead process on this machine, through its owner marker. */
  machineLocal?: boolean;
};

/**
 * What a contender does when `waitMs` runs out:
 *   - `throw` (default): reject with a timeout error;
 *   - `busy`: resolve `{ ok: false, reason: "busy" }`, for a caller with a
 *     domain outcome for contention;
 *   - `proceed`: run `work` unlocked (still re-entrant for its nested frames,
 *     so the wait is paid once), after calling `proceed`. Only for a lease
 *     whose caller judges an unguarded interleaving cheaper than failing.
 */
type OnBusy = "throw" | "busy" | { proceed: () => void };

function metaPath(lockDir: string): string {
  return join(lockDir, META_FILE);
}

function ownerMarker(lockDir: string, token: string): string {
  return join(lockDir, `owner-${token}`);
}

function processIsDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** True if `pid` names a live process on this host. EPERM ⇒ alive but not ours. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readMeta(lockDir: string): Promise<LockMeta | null> {
  try {
    const value = JSON.parse(await readFile(metaPath(lockDir), "utf8")) as LockMeta;
    return typeof value?.pid === "number" && typeof value?.startedAt === "number"
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Whether the holder `meta` describes (or, with no meta, the directory) has aged out. */
function isStale(meta: LockMeta | null, mtimeMs: number, ttlMs: number, now: number): boolean {
  if (!meta) return now - mtimeMs > ttlMs;
  if (meta.host === hostname() && !pidAlive(meta.pid)) return true;
  return now - meta.startedAt > ttlMs;
}

async function breakIfStale(lockDir: string, ttlMs: number, now: number): Promise<void> {
  const info = await stat(lockDir).catch(() => null);
  if (!info) return;
  const meta = await readMeta(lockDir);
  if (meta?.machineLocal) return;
  if (!isStale(meta, info.mtimeMs, ttlMs, now)) return;

  // Re-read the holder token immediately before acting: deciding "stale" took
  // several awaits, and the lock may have been broken and re-acquired in the
  // meantime. That fresh holder must not be evicted.
  const current = await readMeta(lockDir);
  if (current?.token !== meta?.token) return;

  // Move the doomed lock aside rather than `rm`-ing it in place: of two
  // contenders that both decided "stale", only one wins the rename, and the
  // loser re-contends on the winner's fresh lock instead of deleting it.
  const broken = `${lockDir}.broken-${randomUUID()}`;
  try {
    await rename(lockDir, broken);
  } catch {
    return;
  }
  console.warn(
    `codewiki: breaking stale lock ${lockDir} (pid ${meta?.pid ?? "?"}, host ${meta?.host ?? "?"})`,
  );
  await rm(broken, { recursive: true, force: true }).catch(() => {});
}

async function removeLocalOwner(lockDir: string, token: string): Promise<void> {
  // Only the contender that removes this exact owner's marker may remove the
  // remaining files. A delayed contender cannot remove a successor's marker.
  const removed = await unlink(ownerMarker(lockDir, token)).then(() => true, () => false);
  if (!removed) return;
  await unlink(metaPath(lockDir)).catch(() => {});
  await rmdir(lockDir).catch(() => {});
}

async function breakDeadLocalOwner(lockDir: string): Promise<void> {
  const meta = await readMeta(lockDir);
  // An incomplete, foreign or pre-marker lease cannot be reclaimed safely.
  if (meta?.machineLocal !== true || meta.host !== hostname() ||
      !meta.token || !/^[0-9a-f-]{36}$/u.test(meta.token) || !processIsDead(meta.pid)) return;
  await removeLocalOwner(lockDir, meta.token);
}

/**
 * Stamp our ownership on a just-created lock directory and confirm it stuck.
 * The read-back is the fence: if a contender broke and recreated the lock
 * between our `mkdir` and this write, `meta.json` names their token. A failed
 * write means the directory was moved aside under us; it is not removed,
 * because the path may already name the next holder's lock.
 */
async function claim(lockDir: string, now: number, machineLocal: boolean): Promise<string | null> {
  const token = randomUUID();
  const meta: LockMeta = { pid: process.pid, host: hostname(), startedAt: now, token, ...(machineLocal && { machineLocal: true }) };
  try {
    if (machineLocal) await writeFile(ownerMarker(lockDir, token), "", { flag: "wx", mode: 0o600 });
    await writeFile(metaPath(lockDir), JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
  } catch {
    if (machineLocal) await removeLocalOwner(lockDir, token);
    return null;
  }
  return (await readMeta(lockDir))?.token === token ? token : null;
}

/**
 * One non-blocking attempt: create the lock directory, breaking a stale holder
 * once if it is taken. Returns the ownership token {@link releaseCrossProcessLock}
 * needs to tell "my lock" from "the lock that replaced mine", or null. The
 * leases below are the interface; this and the release are the primitive a
 * test uses to stand in for a holder in another process.
 */
export async function acquireCrossProcessLock(
  rawLockDir: string,
  opts: { ttlMs?: number; now?: number; machineLocal?: boolean } = {},
): Promise<string | null> {
  const lockDir = resolve(rawLockDir);
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  const machineLocal = opts.machineLocal ?? false;
  await mkdir(dirname(lockDir), { recursive: true });
  const create = async (): Promise<boolean> => {
    try {
      await mkdir(lockDir);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  if (await create()) return claim(lockDir, now, machineLocal);
  if (machineLocal) await breakDeadLocalOwner(lockDir);
  else await breakIfStale(lockDir, ttlMs, now);
  if (await create()) return claim(lockDir, now, machineLocal);
  return null;
}

/**
 * Release a held lock. With the acquiring `token`, the removal is skipped
 * unless `meta.json` still names it: a holder whose lock was TTL-broken mid-run
 * must not delete the new holder's lock on its way out. Without one, the lock
 * is removed unconditionally (a test standing in for a holder). Safe when the
 * lock is already gone.
 */
export async function releaseCrossProcessLock(rawLockDir: string, token?: string): Promise<void> {
  const lockDir = resolve(rawLockDir);
  if (token !== undefined && (await readMeta(lockDir))?.token !== token) return;
  await rm(lockDir, { recursive: true, force: true }).catch(() => {});
}

const heldLocks = new AsyncLocalStorage<ReadonlyMap<string, string | null>>();

/** Whether this async call chain already holds `lockDir`. */
export function holdsCrossProcessLock(lockDir: string): boolean {
  return heldLocks.getStore()?.has(resolve(lockDir)) ?? false;
}

/** Check that this call chain holds a machine-local lease protected from expiry. */
export async function ownsLocalCrossProcessLock(lockDir: string): Promise<boolean> {
  const path = resolve(lockDir);
  const token = heldLocks.getStore()?.get(path);
  if (!token) return false;
  const meta = await readMeta(path);
  if (meta?.token !== token || meta.host !== hostname() || meta.pid !== process.pid || meta.machineLocal !== true) return false;
  return (await stat(ownerMarker(path, token)).catch(() => null))?.isFile() ?? false;
}

function runHolding<T>(lockDir: string, token: string | null, work: () => Promise<T>): Promise<T> {
  const next = new Map(heldLocks.getStore());
  next.set(lockDir, token);
  return heldLocks.run(next, work);
}

async function acquireWithin(
  lockDir: string,
  opts: CrossProcessLockOptions,
): Promise<string | null> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + (opts.waitMs ?? DEFAULT_WAIT_MS);
  const acquisition = { ...opts, ttlMs };
  let token = await acquireCrossProcessLock(lockDir, acquisition);
  while (token === null && Date.now() < deadline) {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, pollMs));
    token = await acquireCrossProcessLock(lockDir, acquisition);
  }
  return token;
}

async function lease<T>(
  rawLockDir: string,
  work: () => Promise<T>,
  opts: CrossProcessLockOptions,
  onBusy: OnBusy,
): Promise<LockResult<T>> {
  const lockDir = resolve(rawLockDir);
  if (holdsCrossProcessLock(lockDir)) return { ok: true, value: await work() };

  const token = await acquireWithin(lockDir, opts);
  if (token === null) {
    if (onBusy === "busy") return { ok: false, reason: "busy" };
    if (onBusy === "throw") throw new Error(`Timed out waiting for cross-process lock: ${lockDir}`);
    onBusy.proceed();
    return { ok: true, value: await runHolding(lockDir, null, work) };
  }
  try {
    return { ok: true, value: await runHolding(lockDir, token, work) };
  } finally {
    if (opts.machineLocal) await removeLocalOwner(lockDir, token);
    else await releaseCrossProcessLock(lockDir, token);
  }
}

/**
 * Run `work` holding the lock at `lockDir`, released afterwards even if `work`
 * throws (the error propagates). Contention is answered by `onBusy`.
 */
export function withCrossProcessLock<T>(
  lockDir: string,
  work: () => Promise<T>,
  options: CrossProcessLockOptions & { onBusy: "busy" },
): Promise<LockResult<T>>;
export function withCrossProcessLock<T>(
  lockDir: string,
  work: () => Promise<T>,
  options?: CrossProcessLockOptions & { onBusy?: "throw" | { proceed: () => void } },
): Promise<T>;
export async function withCrossProcessLock<T>(
  lockDir: string,
  work: () => Promise<T>,
  options: CrossProcessLockOptions & { onBusy?: OnBusy } = {},
): Promise<T | LockResult<T>> {
  const onBusy = options.onBusy ?? "throw";
  const result = await lease(lockDir, work, options, onBusy);
  if (onBusy === "busy") return result;
  // Only `busy` can resolve unheld; the other policies threw or proceeded.
  return (result as { ok: true; value: T }).value;
}

/**
 * One lease over several lock directories, busy if any of them is. Taken in
 * sorted resolved-path order, so every multi-directory operation shares one
 * global order and two of them cannot deadlock each other.
 */
export async function withCrossProcessLocks<T>(
  lockDirs: readonly string[],
  work: () => Promise<T>,
  options: CrossProcessLockOptions = {},
): Promise<LockResult<T>> {
  const dirs = [...new Set(lockDirs.map((dir) => resolve(dir)))].sort();
  const run = async (index: number): Promise<LockResult<T>> => {
    if (index >= dirs.length) return { ok: true, value: await work() };
    const outer = await lease(dirs[index], () => run(index + 1), options, "busy");
    // An inner busy unwinds through the outer leases, releasing each.
    return outer.ok ? outer.value : outer;
  };
  return run(0);
}
