/**
 * Cross-process leases use an exclusive directory: the MCP server, web server
 * and CLI run in separate processes. The default lease claims it with `mkdir`.
 * Callers choose a directory and policy, including the registry, credentials,
 * decisions, Planning backlog and wiki write lock (`wiki/store/write-lock.ts`).
 *
 * A `meta.json` records the holder so a crashed holder's lock can be broken:
 *   - same host + dead PID  ⇒ stale (the common crash case, detected at once)
 *   - older than the TTL     ⇒ stale (cross-host / PID-reuse backstop)
 * The TTL is therefore a policy each lease must choose longer than its longest
 * live holder: past it, a holder on another host is presumed dead.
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
 * Machine-local Workspace leases have these states:
 * - Acquiring: stage `owner-<token>.json` privately, then rename the populated
 *   directory into place. An empty canonical directory is safe to reclaim.
 * - Held: a live local owner keeps its lease through publication regardless
 *   of age. A contender can recover a verified dead owner.
 * - Released: rename the exact owner to `released-<token>.json`. If the owner
 *   file is held open, publish a token-specific sibling marker. When that
 *   write fails, remember the release in the owning process across bundles
 *   and retry on an unref'd timer until the marker is visible or the token
 *   disappears. The delay caps at four seconds even during a long outage.
 * - Cleanup: a later contender can move the announced owner to the released
 *   state and remove its records. Token-specific paths fence old cleanup.
 *   Removing an empty directory leaves a populated successor alone.
 *
 * Leases are **re-entrant**, keyed by resolved lock directory: write paths nest
 * (a route takes the lock, then calls a service that writes), and a directory
 * lock re-acquired by its own holder would wait out its deadline against
 * itself. AsyncLocalStorage scopes the record to the one async call chain that
 * holds it, so a *concurrent* caller in the same process still contends.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processGlobal } from "@/lib/util/process-global";

const META_FILE = "meta.json";
const DEFAULT_WAIT_MS = 10_000;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_POLL_MS = 25;
const LOCAL_CLEANUP_DELAYS_MS = [25, 50, 100, 200] as const;
const LOCAL_CLEANUP_RETRY_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
const MAX_RELEASE_RETRY_MS = 4000;
const LOCAL_RECORD = /^(owner|released)-([0-9a-f-]{36})\.json$/u;
const localReleases = processGlobal("fs.cross-process-lock.local-releases", () => new Set<string>());

/** `token` is absent only in a meta file forged by hand; it then fences nothing. */
type LockMeta = { pid: number; host?: string; startedAt: number; token?: string; machineLocal?: true };

export type LockResult<T> = { ok: true; value: T } | { ok: false; reason: "busy" };

type CrossProcessLockOptions = {
  /** Cancel a pending lease without interrupting work already in progress. */
  signal?: AbortSignal;
  /** How long a contender polls for a held lock before it is busy. */
  waitMs?: number;
  /** Age past which a holder that cannot be probed is presumed dead. */
  ttlMs?: number;
  pollMs?: number;
  /** Protect a live owner on this machine from expiry and recover interrupted releases. */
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

function localRecord(lockDir: string, phase: "owner" | "released", token: string): string {
  return join(lockDir, `${phase}-${token}.json`);
}

function releaseMarker(lockDir: string, token: string): string {
  return `${lockDir}.released-${token}`;
}

async function localReleaseAnnounced(lockDir: string, token: string): Promise<boolean> {
  const marker = releaseMarker(lockDir, token);
  return localReleases.has(marker) || ((await lstat(marker).catch(() => null))?.isFile() ?? false);
}

async function publishLocalRelease(marker: string): Promise<boolean> {
  try {
    // Only existence matters, so creation publishes the whole marker.
    await writeFile(marker, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" &&
      ((await lstat(marker).catch(() => null))?.isFile() ?? false);
  }
}

async function retryLocalReleaseAnnouncement(lockDir: string, token: string, marker: string): Promise<void> {
  const owner = localRecord(lockDir, "owner", token);
  for (let ms = 250; ; ms = Math.min(ms * 2, MAX_RELEASE_RETRY_MS)) {
    // The owner may be idle or exiting. Leave cleanup to the next contender
    // once the marker is visible, and never keep an idle process alive.
    await delay(ms, undefined, { ref: false });
    if (!localReleases.has(marker)) return;
    try {
      await lstat(owner);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
      localReleases.delete(marker);
      return;
    }
    if (!localReleases.has(marker)) return;
    if (await publishLocalRelease(marker)) {
      localReleases.delete(marker);
      return;
    }
  }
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

async function readLockMeta(path: string): Promise<LockMeta | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as LockMeta;
    return typeof value?.pid === "number" && typeof value?.startedAt === "number"
      ? value
      : null;
  } catch {
    return null;
  }
}

function readMeta(lockDir: string): Promise<LockMeta | null> {
  return readLockMeta(metaPath(lockDir));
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
  if (!current) {
    const entries = await readdir(lockDir).catch(() => null);
    if (!entries || entries.some((entry) => LOCAL_RECORD.test(entry))) return;
  }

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

async function retryLocalCleanup(work: () => Promise<void>): Promise<"done" | "missing" | "blocked"> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await work();
      return "done";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return "missing";
      const delay = LOCAL_CLEANUP_DELAYS_MS[attempt];
      if (!code || !LOCAL_CLEANUP_RETRY_CODES.has(code) || delay === undefined) return "blocked";
      await new Promise<void>((resume) => setTimeout(resume, delay));
    }
  }
}

function removeEmptyLocalLock(lockDir: string) {
  // Only a released directory can be empty. A successor arrives populated,
  // so even delayed rmdir retries cannot remove a live lease.
  return retryLocalCleanup(() => rmdir(lockDir));
}

async function finishLocalRelease(lockDir: string, token: string): Promise<boolean> {
  if (await retryLocalCleanup(() => unlink(localRecord(lockDir, "released", token))) === "blocked") return false;
  const marker = releaseMarker(lockDir, token);
  localReleases.delete(marker);
  await unlink(marker).catch(() => {});
  return await removeEmptyLocalLock(lockDir) !== "blocked";
}

async function releaseLocalOwner(lockDir: string, token: string, announceOnFailure = false): Promise<boolean> {
  const released = localRecord(lockDir, "released", token);
  // Renaming the exact owner's record commits release and preserves its
  // identity for a later contender if cleanup is interrupted.
  const result = await retryLocalCleanup(() => rename(localRecord(lockDir, "owner", token), released));
  if (result === "done") return finishLocalRelease(lockDir, token);
  if (result === "blocked" && announceOnFailure) {
    const marker = releaseMarker(lockDir, token);
    if (!await publishLocalRelease(marker)) {
      localReleases.add(marker);
      void retryLocalReleaseAnnouncement(lockDir, token, marker);
    }
  }
  return false;
}

async function clearLocalSlot(lockDir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(lockDir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (entries.length === 0) return await removeEmptyLocalLock(lockDir) !== "blocked";
  if (entries.length !== 1) return false;
  const entry = entries[0]!;
  const match = LOCAL_RECORD.exec(entry);
  if (!match) return false;
  const [, phase] = match;
  const token = match[2]!;
  const record = join(lockDir, entry);
  const meta = await readLockMeta(record);
  if (meta?.machineLocal !== true || meta.host !== hostname() || meta.token !== token) return false;
  if (phase === "released") return finishLocalRelease(lockDir, token);
  return (await localReleaseAnnounced(lockDir, token) || processIsDead(meta.pid)) && await releaseLocalOwner(lockDir, token);
}

async function acquireLocalLock(lockDir: string, now: number): Promise<string | null> {
  if (!await clearLocalSlot(lockDir)) return null;
  const token = randomUUID();
  // The Workspace lock key adds 64 characters, which can put mkdtemp past
  // Windows MAX_PATH. Use a short sibling and publish to the same lock directory.
  const staging = await mkdtemp(join(dirname(lockDir), ".pending-"));
  let published = false;
  try {
    const meta: LockMeta = { pid: process.pid, host: hostname(), startedAt: now, token, machineLocal: true };
    await writeFile(localRecord(staging, "owner", token), JSON.stringify(meta), { encoding: "utf8", flag: "wx", mode: 0o600 });
    try {
      // A populated destination is exclusive on both POSIX and Windows.
      await rename(staging, lockDir);
      published = true;
      return token;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EBUSY") return null;
      throw error;
    }
  } finally {
    // After publication another acquisition can reuse the vacant staging name.
    if (!published) {
      await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }).catch(() => {});
    }
  }
}

/**
 * Stamp our ownership on a just-created lock directory and confirm it stuck.
 * The read-back is the fence: if a contender broke and recreated the lock
 * between our `mkdir` and this write, `meta.json` names their token. A failed
 * write means the directory was moved aside under us; it is not removed,
 * because the path may already name the next holder's lock.
 */
async function claim(lockDir: string, now: number): Promise<string | null> {
  const token = randomUUID();
  const meta: LockMeta = { pid: process.pid, host: hostname(), startedAt: now, token };
  try {
    await writeFile(metaPath(lockDir), JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
  } catch {
    return null;
  }
  return (await readMeta(lockDir))?.token === token ? token : null;
}

/**
 * Windows answers EPERM or EBUSY to creating a lock directory while a released
 * one is still pending deletion, so a contender polling through a release
 * meets it. That is contention only while the directory is still there: with
 * none to contend with, the error is a real fault, such as an ACL that allows
 * the parent and denies the lock directory, and it must surface rather than
 * read as busy, which a `proceed` policy would answer by running unlocked
 * (COD-327).
 */
const DELETE_PENDING_CODES = new Set(["EPERM", "EBUSY"]);

/** A lock directory Windows still holds as pending deletion, with the error creating it gave. */
type DeletePending = { pending: NodeJS.ErrnoException };

async function stillPresent(lockDir: string): Promise<boolean> {
  try {
    await lstat(lockDir);
    return true;
  } catch (error) {
    // A delete-pending entry refuses to be opened; only ENOENT says it is gone.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

async function attemptCrossProcessLock(
  rawLockDir: string,
  opts: { ttlMs?: number; now?: number; machineLocal?: boolean },
): Promise<string | null | DeletePending> {
  const lockDir = resolve(rawLockDir);
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  await mkdir(dirname(lockDir), { recursive: true });
  if (opts.machineLocal) return acquireLocalLock(lockDir, now);
  const create = async (): Promise<boolean | DeletePending> => {
    for (let retried = false; ; retried = true) {
      try {
        await mkdir(lockDir);
        return true;
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (failure.code === "EEXIST") return false;
        if (process.platform !== "win32" || !DELETE_PENDING_CODES.has(failure.code ?? "")) throw error;
        if (await stillPresent(lockDir)) return { pending: failure };
        // Gone since: a deletion that just finished, or nothing to contend with.
        if (retried) throw error;
      }
    }
  };
  let created = await create();
  if (created === true) return claim(lockDir, now);
  if (created !== false) return created;
  await breakIfStale(lockDir, ttlMs, now);
  created = await create();
  if (created === true) return claim(lockDir, now);
  return created === false ? null : created;
}

/**
 * One non-blocking attempt, with one chance to recover a prior holder. The
 * leases below pair acquisition with release for both policies. Tests use
 * this primitive to stand in for a holder and inspect its ownership token.
 */
export async function acquireCrossProcessLock(
  rawLockDir: string,
  opts: { ttlMs?: number; now?: number; machineLocal?: boolean } = {},
): Promise<string | null> {
  const attempt = await attemptCrossProcessLock(rawLockDir, opts);
  return typeof attempt === "string" ? attempt : null;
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
  const meta = await readLockMeta(localRecord(path, "owner", token));
  return meta?.token === token && meta.host === hostname() && meta.pid === process.pid &&
    meta.machineLocal === true && !await localReleaseAnnounced(path, token);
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
  let attempt = await attemptCrossProcessLock(lockDir, acquisition);
  while (typeof attempt !== "string" && Date.now() < deadline) {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, pollMs));
    opts.signal?.throwIfAborted();
    attempt = await attemptCrossProcessLock(lockDir, acquisition);
  }
  // Still pending deletion at the deadline: no holder was ever seen, so the
  // error surfaces before any busy policy can run the work unlocked.
  if (attempt !== null && typeof attempt === "object") throw attempt.pending;
  return attempt;
}

async function lease<T>(
  rawLockDir: string,
  work: () => Promise<T>,
  opts: CrossProcessLockOptions,
  onBusy: OnBusy,
): Promise<LockResult<T>> {
  const lockDir = resolve(rawLockDir);
  opts.signal?.throwIfAborted();
  if (holdsCrossProcessLock(lockDir)) return { ok: true, value: await work() };

  const token = await acquireWithin(lockDir, opts);
  if (token === null) {
    opts.signal?.throwIfAborted();
    if (onBusy === "busy") return { ok: false, reason: "busy" };
    if (onBusy === "throw") throw new Error(`Timed out waiting for cross-process lock: ${lockDir}`);
    onBusy.proceed();
    return { ok: true, value: await runHolding(lockDir, null, work) };
  }
  try {
    opts.signal?.throwIfAborted();
    return { ok: true, value: await runHolding(lockDir, token, work) };
  } finally {
    if (opts.machineLocal) await releaseLocalOwner(lockDir, token, true);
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
