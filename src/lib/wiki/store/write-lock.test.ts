import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { scratchDir } from "@/test/scratch-dir";
import { WIKI_DIR, wikiWriteLockDir } from "./layout";
import {
  _setAfterLockAcquireForTests,
  withWikiCacheWrite,
  withPreparedWikiWrite,
  withWikiWrite,
  withWikiWriteOrBusy,
  withWikiWritesOrBusy,
} from "./write-lock";

describe("wiki write lock", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await scratchDir("write-lock-");
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
  });
  afterEach(async () => {
    _setAfterLockAcquireForTests(null);
    vi.restoreAllMocks();
    await rm(wikiWriteLockDir(wikiDir), { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it("runs a transaction holding the lock outside the wiki dir, then releases it", async () => {
    const result = await withWikiWriteOrBusy(wikiDir, async () => {
      await expect(stat(wikiWriteLockDir(wikiDir))).resolves.toBeTruthy();
      return 42;
    });
    expect(result).toEqual({ ok: true, value: 42 });
    await expect(stat(wikiWriteLockDir(wikiDir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports busy without invoking a mutation outside its lease", async () => {
    const write = vi.fn(async () => "written");
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    try {
      await expect(
        withWikiWriteOrBusy(wikiDir, async () => "unreachable", { waitMs: 50 }),
      ).resolves.toEqual({ ok: false, reason: "busy" });
      await expect(withWikiWrite(wikiDir, write, { waitMs: 50 })).rejects.toMatchObject({ outcome: "busy" });
      expect(write).not.toHaveBeenCalled();
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!);
    }
    await expect(withWikiWrite(wikiDir, write)).resolves.toBe("written");
    expect(write).toHaveBeenCalledOnce();
  });

  it("does not publish a prepared candidate cancelled during lease entry, and releases the lease", async () => {
    const controller = new AbortController();
    const publish = vi.fn(async () => "written");
    _setAfterLockAcquireForTests(() => controller.abort());
    await expect(
      withPreparedWikiWrite(wikiDir, publish, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(publish).not.toHaveBeenCalled();
    await expect(withWikiWrite(wikiDir, publish, { waitMs: 0 })).resolves.toBe("written");
    expect(publish).toHaveBeenCalledOnce();
  });

  it("stops waiting for a held lease when cancelled before publication", async () => {
    const controller = new AbortController();
    const publish = vi.fn(async () => "written");
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    const onBusy = vi.fn(() => controller.abort());
    try {
      await expect(
        withPreparedWikiWrite(wikiDir, publish, { signal: controller.signal, onBusy, waitMs: 1 }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(onBusy).toHaveBeenCalledOnce();
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!);
    }
  });

  it.each([true, false])("rechecks a prepared candidate once after contention (prior changed: %s)", async (changed) => {
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    const prepare = vi.fn(() => ({ prior: "first", content: "candidate" }));
    const prepared = prepare();
    let current = "first";
    const publish = vi.fn(async () => {
      if (current !== prepared.prior) return "conflict";
      current = prepared.content;
      return "written";
    });
    let release: Promise<void> | undefined;
    try {
      const result = await withPreparedWikiWrite(wikiDir, publish, {
        waitMs: 50,
        onBusy() {
          if (changed) current = "concurrent edit";
          release ??= releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!);
        },
      });
      expect(result).toEqual({ ok: true, value: changed ? "conflict" : "written" });
      expect(current).toBe(changed ? "concurrent edit" : "candidate");
      expect(prepare).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      await (release ?? releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!));
    }
  });

  it("degrades a Routing map rebuild after a short wait, but holds a mutation for a transaction's", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    try {
      // Ordered, not timed: the mutation starts waiting first, yet the rebuild
      // gives up on the held lock and finishes while the mutation still waits.
      let settled = false;
      const write = withWikiWrite(wikiDir, async () => "written").finally(() => {
        settled = true;
      });
      await expect(withWikiCacheWrite(wikiDir, async () => "rebuilt")).resolves.toBe("rebuilt");
      expect(settled).toBe(false);
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!);
      await expect(write).resolves.toBe("written");
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!).catch(() => {});
    }
  });

  it("is one lock for both entry points, re-entrant across them", async () => {
    const result = await withWikiWriteOrBusy(wikiDir, () =>
      withWikiWrite(wikiDir, async () => "nested", { waitMs: 0 }),
    );
    expect(result).toEqual({ ok: true, value: "nested" });
  });

  it("leases several wiki dirs at once, busy when any is held", async () => {
    const other = join(cwd, "other-wiki");
    await expect(withWikiWritesOrBusy([wikiDir, other], async () => "moved")).resolves.toEqual({
      ok: true,
      value: "moved",
    });
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(other));
    try {
      await expect(
        withWikiWritesOrBusy([wikiDir, other], async () => "unreachable", { waitMs: 50 }),
      ).resolves.toEqual({ ok: false, reason: "busy" });
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(other), holder!);
      await rm(wikiWriteLockDir(other), { recursive: true, force: true });
    }
  });
});
