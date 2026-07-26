import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

const META_FILE = "meta.json";
const DEFAULT_WAIT_MS = 10_000;
const DEFAULT_TTL_MS = 60_000;
const POLL_MS = 25;

type LockMeta = {
  pid: number;
  host: string;
  startedAt: number;
  token: string;
};

const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

function metaPath(lockDir: string): string {
  return join(lockDir, META_FILE);
}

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
    return typeof value.pid === "number" &&
      typeof value.host === "string" &&
      typeof value.startedAt === "number" &&
      typeof value.token === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

async function breakIfStale(lockDir: string, ttlMs: number): Promise<void> {
  const info = await stat(lockDir).catch(() => null);
  if (!info) return;
  const meta = await readMeta(lockDir);
  const stale =
    meta === null
      ? Date.now() - info.mtimeMs > ttlMs
      : (meta.host === hostname() && !pidAlive(meta.pid)) ||
        Date.now() - meta.startedAt > ttlMs;
  if (!stale) return;

  const current = await readMeta(lockDir);
  if (current?.token !== meta?.token) return;
  const broken = `${lockDir}.broken-${randomUUID()}`;
  try {
    await rename(lockDir, broken);
  } catch {
    return;
  }
  await rm(broken, { recursive: true, force: true }).catch(() => {});
}

async function tryAcquire(
  lockDir: string,
  ttlMs: number,
): Promise<string | null> {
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

  if (!(await create())) {
    await breakIfStale(lockDir, ttlMs);
    if (!(await create())) return null;
  }

  const token = randomUUID();
  const meta: LockMeta = {
    pid: process.pid,
    host: hostname(),
    startedAt: Date.now(),
    token,
  };
  try {
    await writeFile(metaPath(lockDir), JSON.stringify(meta), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    await rm(lockDir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return (await readMeta(lockDir))?.token === token ? token : null;
}

async function acquire(
  lockDir: string,
  waitMs: number,
  ttlMs: number,
): Promise<string> {
  const deadline = Date.now() + waitMs;
  let token = await tryAcquire(lockDir, ttlMs);
  while (token === null && Date.now() < deadline) {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, POLL_MS));
    token = await tryAcquire(lockDir, ttlMs);
  }
  if (token === null) {
    throw new Error(`Timed out waiting for cross-process lock: ${lockDir}`);
  }
  return token;
}

async function release(lockDir: string, token: string): Promise<void> {
  if ((await readMeta(lockDir))?.token !== token) return;
  await rm(lockDir, { recursive: true, force: true });
}

/**
 * Run a short read-modify-write cycle under an exclusive directory lock.
 * Directory creation is atomic across Node processes and works on Windows.
 */
export async function withCrossProcessLock<T>(
  rawLockDir: string,
  work: () => Promise<T>,
  options: { waitMs?: number; ttlMs?: number } = {},
): Promise<T> {
  const lockDir = resolve(rawLockDir);
  if (heldLocks.getStore()?.has(lockDir)) return work();

  const token = await acquire(
    lockDir,
    options.waitMs ?? DEFAULT_WAIT_MS,
    options.ttlMs ?? DEFAULT_TTL_MS,
  );
  const nextHeld = new Set(heldLocks.getStore() ?? []);
  nextHeld.add(lockDir);
  try {
    return await heldLocks.run(nextHeld, work);
  } finally {
    await release(lockDir, token);
  }
}
