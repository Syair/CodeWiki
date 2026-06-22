import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import {
  tryAcquireExpandLock,
  releaseExpandLock,
  withExpandLock,
} from "./expand-lock";

const LOCK_DIR = join(WIKI_DIR, ".locks", "expand");

describe("expand-lock", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "expand-lock-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("grants the lock once, refuses while held, regrants after release", async () => {
    expect(await tryAcquireExpandLock(cwd)).toBe(true);
    expect(await tryAcquireExpandLock(cwd)).toBe(false);
    await releaseExpandLock(cwd);
    expect(await tryAcquireExpandLock(cwd)).toBe(true);
  });

  it("breaks a stale lock whose holder PID is dead (same host)", async () => {
    // Forge a held lock owned by a PID that cannot be alive.
    await mkdir(join(cwd, LOCK_DIR), { recursive: true });
    await writeFile(
      join(cwd, LOCK_DIR, "meta.json"),
      JSON.stringify({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() }),
      "utf8",
    );
    // Dead holder ⇒ acquisition breaks it and succeeds.
    expect(await tryAcquireExpandLock(cwd)).toBe(true);
  });

  it("breaks a lock older than the TTL even if the PID looks alive", async () => {
    await mkdir(join(cwd, LOCK_DIR), { recursive: true });
    await writeFile(
      join(cwd, LOCK_DIR, "meta.json"),
      // Our own live PID, but started long ago and a tiny TTL.
      JSON.stringify({ pid: process.pid, host: hostname(), startedAt: 1000 }),
      "utf8",
    );
    expect(await tryAcquireExpandLock(cwd, { ttlMs: 10, now: 1_000_000 })).toBe(true);
  });

  it("withExpandLock runs fn, returns its value, and releases", async () => {
    const res = await withExpandLock(cwd, async () => 42);
    expect(res).toEqual({ ok: true, value: 42 });
    await expect(stat(join(cwd, LOCK_DIR))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("withExpandLock releases even when fn throws", async () => {
    await expect(
      withExpandLock(cwd, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(stat(join(cwd, LOCK_DIR))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("withExpandLock returns busy when the lock can't be acquired in time", async () => {
    expect(await tryAcquireExpandLock(cwd)).toBe(true); // hold it (live PID, fresh)
    const res = await withExpandLock(cwd, async () => "unreachable", {
      waitMs: 150,
    });
    expect(res).toEqual({ ok: false, reason: "busy" });
    await releaseExpandLock(cwd);
  });
});
