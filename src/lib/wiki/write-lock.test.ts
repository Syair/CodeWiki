import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { scratchDir } from "@/test/scratch-dir";
import { WIKI_DIR, wikiWriteLockDir } from "./layout";
import {
  _setAfterLockAcquireForTests,
  withWikiCacheWrite,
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

  it("reports a transaction busy against another holder, and a write proceeds unlocked", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    try {
      await expect(
        withWikiWriteOrBusy(wikiDir, async () => "unreachable", { waitMs: 50 }),
      ).resolves.toEqual({ ok: false, reason: "busy" });
      await expect(withWikiWrite(wikiDir, async () => "written", { waitMs: 50 })).resolves.toBe(
        "written",
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("writing unlocked"));
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), holder!);
    }
  });

  it("degrades a Routing map rebuild after a short wait, but holds a mutation for a transaction's", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    try {
      const started = Date.now();
      await expect(withWikiCacheWrite(wikiDir, async () => "rebuilt")).resolves.toBe("rebuilt");
      expect(Date.now() - started).toBeLessThan(2_000);
      let settled = false;
      const write = withWikiWrite(wikiDir, async () => "written").finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 800));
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

  it("runs the test seam once per top-level lease, never for nested frames", async () => {
    const hook = vi.fn();
    _setAfterLockAcquireForTests(hook);
    await withWikiWrite(wikiDir, () => withWikiWrite(wikiDir, async () => {}));
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(wikiDir);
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
