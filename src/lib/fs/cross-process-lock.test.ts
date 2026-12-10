import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "@/test/scratch-dir";
import {
  acquireCrossProcessLock,
  holdsCrossProcessLock,
  releaseCrossProcessLock,
  withCrossProcessLock,
  withCrossProcessLocks,
} from "./cross-process-lock";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

function runWorker(env: Record<string, string>): Promise<void> {
  const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const script = `
    import { readdir, readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { withCrossProcessLock } from "./src/lib/fs/cross-process-lock.ts";
    (async () => {
    await writeFile(join(process.env.READY_DIR, process.env.WORKER_ID), "ready");
    while ((await readdir(process.env.READY_DIR)).length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await withCrossProcessLock(process.env.LOCK_DIR, async () => {
      const current = Number(await readFile(process.env.COUNTER_PATH, "utf8"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await writeFile(process.env.COUNTER_PATH, String(current + 1), "utf8");
    });
    })();
  `;
  return new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, [tsx, "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", rejectWorker);
    child.on("exit", (code) => {
      if (code === 0) resolveWorker();
      else rejectWorker(new Error(`lock worker exited ${code}: ${stderr}`));
    });
  });
}

describe("withCrossProcessLock", () => {
  it("serializes read-modify-write cycles in independent processes", async () => {
    const root = await scratchDir("codewiki-process-lock-");
    roots.push(root);
    const readyDir = join(root, "ready");
    const counterPath = join(root, "counter.txt");
    await mkdir(readyDir);
    await writeFile(counterPath, "0", "utf8");
    const shared = {
      READY_DIR: readyDir,
      LOCK_DIR: join(root, "locks", "write"),
      COUNTER_PATH: counterPath,
    };

    await Promise.all([
      runWorker({ ...shared, WORKER_ID: "a" }),
      runWorker({ ...shared, WORKER_ID: "b" }),
    ]);

    expect(await readFile(counterPath, "utf8")).toBe("2");
  });
});

describe("cross-process lock", () => {
  let lockDir: string;
  beforeEach(async () => {
    const root = await scratchDir("codewiki-lock-");
    roots.push(root);
    lockDir = join(root, "locks", "write");
  });

  /** Forge a lock held by `meta`, as a holder in another process leaves it. */
  async function forge(meta: Record<string, unknown>): Promise<void> {
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, "meta.json"), JSON.stringify(meta), "utf8");
  }

  it("grants the lock once, refuses while held, regrants after release", async () => {
    const token = await acquireCrossProcessLock(lockDir);
    expect(token).not.toBeNull();
    expect(await acquireCrossProcessLock(lockDir)).toBeNull();
    await releaseCrossProcessLock(lockDir, token!);
    expect(await acquireCrossProcessLock(lockDir)).not.toBeNull();
  });

  it("breaks a stale lock whose holder PID is dead (same host)", async () => {
    await forge({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() });
    expect(await acquireCrossProcessLock(lockDir)).not.toBeNull();
  });

  it("breaks a lock older than the TTL even if the PID looks alive", async () => {
    await forge({ pid: process.pid, host: hostname(), startedAt: 1000 });
    expect(await acquireCrossProcessLock(lockDir, { ttlMs: 10, now: 1_000_000 })).not.toBeNull();
  });

  it("protects machine-local owners from age and fences simultaneous recovery of a dead holder", async () => {
    const machineLocal = { machineLocal: true, ttlMs: 1 };
    const mine = await acquireCrossProcessLock(lockDir, { ...machineLocal, now: 1_000 });
    expect(mine).not.toBeNull();
    expect(await acquireCrossProcessLock(lockDir, { ...machineLocal, now: 60_000 })).toBeNull();

    const path = join(lockDir, "meta.json");
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), pid: 2 ** 30 }));
    const contenders = await Promise.all([
      acquireCrossProcessLock(lockDir, machineLocal),
      acquireCrossProcessLock(lockDir, machineLocal),
    ]);
    const successor = contenders.find((token) => token !== null);
    expect(contenders.filter((token) => token !== null)).toHaveLength(1);
    expect(successor).not.toBe(mine);
    expect(JSON.parse(await readFile(path, "utf8")).token).toBe(successor);
  });

  it("keeps a live holder's lock within the TTL", async () => {
    await forge({ pid: process.pid, host: hostname(), startedAt: Date.now(), token: "theirs" });
    expect(await acquireCrossProcessLock(lockDir)).toBeNull();
  });

  it("refuses to release a lock that was broken and re-acquired by someone else", async () => {
    const mine = await acquireCrossProcessLock(lockDir, { ttlMs: 10, now: 1000 });
    expect(mine).not.toBeNull();
    // Our lock ages out and a fresh contender takes it.
    const theirs = await acquireCrossProcessLock(lockDir, { ttlMs: 10, now: 1_000_000 });
    expect(theirs).not.toBeNull();
    expect(theirs).not.toBe(mine);

    // Finishing up must not delete the lock we no longer own.
    await releaseCrossProcessLock(lockDir, mine!);
    await expect(stat(lockDir)).resolves.toBeTruthy();
    await releaseCrossProcessLock(lockDir, theirs!);
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a live critical section's stolen lock intact when that section finishes", async () => {
    // A contender TTL-breaks a lock whose critical section is still running:
    // the broken holder's release must not take the new holder's lock with it.
    let stolen: string | null = null;
    const value = await withCrossProcessLock(lockDir, async () => {
      stolen = await acquireCrossProcessLock(lockDir, { ttlMs: 1, now: Date.now() + 60_000 });
      return "done";
    });
    expect(value).toBe("done");
    expect(stolen).not.toBeNull();
    await expect(stat(lockDir)).resolves.toBeTruthy();
    await releaseCrossProcessLock(lockDir, stolen!);
  });

  it("grants a broken stale lock to exactly one of two simultaneous contenders", async () => {
    await forge({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() });
    const held = await Promise.all([
      acquireCrossProcessLock(lockDir),
      acquireCrossProcessLock(lockDir),
    ]);
    expect(held.filter((token) => token !== null)).toHaveLength(1);
  });

  it("leaves no broken-lock debris behind after breaking a stale holder", async () => {
    await forge({ pid: 2 ** 30, host: hostname(), startedAt: Date.now() });
    expect(await acquireCrossProcessLock(lockDir)).not.toBeNull();
    expect(await readdir(dirname(lockDir))).toEqual(["write"]);
  });

  it("is re-entrant for its own call chain and contended for a concurrent one", async () => {
    const order: string[] = [];
    let inner!: () => void;
    const innerEntered = new Promise<void>((resolveInner) => {
      inner = resolveInner;
    });
    const outer = withCrossProcessLock(lockDir, async () => {
      // Re-acquiring from the holder's own chain runs at once.
      await withCrossProcessLock(lockDir, async () => order.push("nested"), { waitMs: 0 });
      inner();
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      order.push("outer done");
    });
    await innerEntered;
    // A concurrent chain in the same process waits for the holder.
    await withCrossProcessLock(lockDir, async () => order.push("concurrent"));
    await outer;
    expect(order).toEqual(["nested", "outer done", "concurrent"]);
  });

  it("answers contention by its busy policy", async () => {
    const holder = await acquireCrossProcessLock(lockDir);
    try {
      await expect(
        withCrossProcessLock(lockDir, async () => "unreachable", { waitMs: 50 }),
      ).rejects.toThrow("Timed out waiting for cross-process lock");
      await expect(
        withCrossProcessLock(lockDir, async () => "unreachable", { waitMs: 50, onBusy: "busy" }),
      ).resolves.toEqual({ ok: false, reason: "busy" });
      const proceeded = vi.fn();
      await expect(
        withCrossProcessLock(lockDir, async () => "unlocked", {
          waitMs: 50,
          onBusy: { proceed: proceeded },
        }),
      ).resolves.toBe("unlocked");
      expect(proceeded).toHaveBeenCalledTimes(1);
      // Proceeding never takes or drops the holder's lock.
      await expect(stat(lockDir)).resolves.toBeTruthy();
    } finally {
      await releaseCrossProcessLock(lockDir, holder!);
    }
  });

  it("releases the lock even when the work throws", async () => {
    await expect(
      withCrossProcessLock(lockDir, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes several locks as one lease, busy and fully released if any is held", async () => {
    const other = join(dirname(lockDir), "other");
    await expect(
      withCrossProcessLocks([other, lockDir], async () => {
        expect(holdsCrossProcessLock(lockDir) && holdsCrossProcessLock(other)).toBe(true);
        return 7;
      }),
    ).resolves.toEqual({ ok: true, value: 7 });

    const holder = await acquireCrossProcessLock(other);
    await expect(
      withCrossProcessLocks([lockDir, other], async () => "unreachable", { waitMs: 50 }),
    ).resolves.toEqual({ ok: false, reason: "busy" });
    // The lock taken before the busy one was released on the way out.
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
    await releaseCrossProcessLock(other, holder!);
  });
});
