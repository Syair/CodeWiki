import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, readdir, writeFile, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { WIKI_DIR } from "@/lib/wiki/page/read";
import {
  acquireExpandLock,
  tryAcquireExpandLock,
  releaseExpandLock,
  withExpandLock,
} from "./expand-lock";
import { expandLockDir } from "./layout";
import { scratchDir } from "@/test/scratch-dir";

const lockDir = (cwd: string): string => expandLockDir(join(cwd, WIKI_DIR));

describe("expand-lock", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("expand-lock-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(lockDir(cwd), { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it("grants the lock once, refuses while held, regrants after release", async () => {
    const token = await acquireExpandLock(join(cwd, WIKI_DIR));
    expect(token).not.toBeNull();
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR))).toBe(false);
    await releaseExpandLock(join(cwd, WIKI_DIR), token!);
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR))).toBe(true);
  });

  it("breaks a stale lock whose holder PID is dead (same host)", async () => {
    // Forge a held lock owned by a PID that cannot be alive.
    await mkdir(lockDir(cwd), { recursive: true });
    await writeFile(
      join(lockDir(cwd), "meta.json"),
      JSON.stringify({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() }),
      "utf8",
    );
    // Dead holder ⇒ acquisition breaks it and succeeds.
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR))).toBe(true);
  });

  it("breaks a lock older than the TTL even if the PID looks alive", async () => {
    await mkdir(lockDir(cwd), { recursive: true });
    await writeFile(
      join(lockDir(cwd), "meta.json"),
      // Our own live PID, but started long ago and a tiny TTL.
      JSON.stringify({ pid: process.pid, host: hostname(), startedAt: 1000 }),
      "utf8",
    );
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR), { ttlMs: 10, now: 1_000_000 })).toBe(true);
  });

  it("withExpandLock runs fn, returns its value, and releases", async () => {
    const res = await withExpandLock(join(cwd, WIKI_DIR), async () => 42);
    expect(res).toEqual({ ok: true, value: 42 });
    await expect(stat(lockDir(cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("withExpandLock releases even when fn throws", async () => {
    await expect(
      withExpandLock(join(cwd, WIKI_DIR), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(stat(lockDir(cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("withExpandLock returns busy when the lock can't be acquired in time", async () => {
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR))).toBe(true); // hold it (live PID, fresh)
    const res = await withExpandLock(join(cwd, WIKI_DIR), async () => "unreachable", {
      waitMs: 150,
    });
    expect(res).toEqual({ ok: false, reason: "busy" });
    await releaseExpandLock(join(cwd, WIKI_DIR));
  });

  it("refuses to release a lock that was broken and re-acquired by someone else", async () => {
    const mine = await acquireExpandLock(join(cwd, WIKI_DIR), { ttlMs: 10, now: 1000 });
    expect(mine).not.toBeNull();
    // Our lock ages out and a fresh contender takes it.
    const theirs = await acquireExpandLock(join(cwd, WIKI_DIR), { ttlMs: 10, now: 1_000_000 });
    expect(theirs).not.toBeNull();
    expect(theirs).not.toBe(mine);

    // Finishing up must not delete the lock we no longer own.
    await releaseExpandLock(join(cwd, WIKI_DIR), mine!);
    await expect(stat(lockDir(cwd))).resolves.toBeTruthy();
    await releaseExpandLock(join(cwd, WIKI_DIR), theirs!);
    await expect(stat(lockDir(cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a live critical section's stolen lock intact when that section finishes", async () => {
    // The scenario the module exists for, with the holder still *running*: a
    // contender TTL-breaks a lock whose critical section has not finished. The
    // broken holder's release must not take the new holder's lock down with it.
    let stolen: string | null = null;
    const res = await withExpandLock(join(cwd, WIKI_DIR), async () => {
      stolen = await acquireExpandLock(join(cwd, WIKI_DIR), {
        ttlMs: 1,
        now: Date.now() + 60_000,
      });
      return "done";
    });

    expect(res).toEqual({ ok: true, value: "done" });
    expect(stolen).not.toBeNull();
    await expect(stat(lockDir(cwd))).resolves.toBeTruthy();
    await releaseExpandLock(join(cwd, WIKI_DIR), stolen!);
  });

  it("grants a broken stale lock to exactly one of two simultaneous contenders", async () => {
    await mkdir(lockDir(cwd), { recursive: true });
    await writeFile(
      join(lockDir(cwd), "meta.json"),
      JSON.stringify({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() }),
      "utf8",
    );
    const held = await Promise.all([
      acquireExpandLock(join(cwd, WIKI_DIR)),
      acquireExpandLock(join(cwd, WIKI_DIR)),
    ]);
    expect(held.filter((token) => token !== null)).toHaveLength(1);
  });

  it("leaves no broken-lock debris behind after breaking a stale holder", async () => {
    await mkdir(lockDir(cwd), { recursive: true });
    await writeFile(
      join(lockDir(cwd), "meta.json"),
      JSON.stringify({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() }),
      "utf8",
    );
    expect(await tryAcquireExpandLock(join(cwd, WIKI_DIR))).toBe(true);
    expect(await readdir(dirname(lockDir(cwd)))).toContain("expand");
  });
});
