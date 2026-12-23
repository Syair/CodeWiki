import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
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

// Starting PowerShell or a tsx process on a Windows worker that is running
// the rest of the suite can take several seconds. Each child gets its own
// bound, and a test that waits on children gets a budget that covers all of
// them, so a slow start fails on the child that stalled rather than as an
// anonymous test timeout. A budget below the sum of its children's bounds is
// what made these tests flaky on Windows.
const CHILD_START_MS = 15_000;
const childBudget = (children: number, otherWaitsMs = 0) => children * CHILD_START_MS + otherWaitsMs + 5_000;

vi.mock("node:timers/promises", async actual => {
  const timers = await actual<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  return {
    ...fs, mkdir: vi.fn(fs.mkdir), rename: vi.fn(fs.rename), rmdir: vi.fn(fs.rmdir), unlink: vi.fn(fs.unlink),
    writeFile: vi.fn(fs.writeFile),
  };
});

afterEach(async () => {
  vi.mocked(delay).mockReset();
  vi.mocked(mkdir).mockReset();
  vi.mocked(rename).mockReset();
  vi.mocked(rmdir).mockReset();
  vi.mocked(unlink).mockReset();
  vi.mocked(writeFile).mockReset();
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function acquireFromAnotherProcess(lockDir: string) {
  const script = `
    import { withCrossProcessLock } from "./src/lib/fs/cross-process-lock.ts";
    withCrossProcessLock(process.env.CODEWIKI_TEST_LOCK, async () => "acquired", { machineLocal: true, waitMs: 3500 })
      .then((result) => console.log(result), (error) => { console.error(error); process.exitCode = 1; });
  `;
  const result = await promisify(execFile)(process.execPath, [
    join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"), "--eval", script,
  ], { env: { ...process.env, CODEWIKI_TEST_LOCK: lockDir }, timeout: CHILD_START_MS });
  expect(result.stdout.trim()).toBe("acquired");
}

function holdWindowsOwnerRecord(path: string) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $record = [IO.File]::Open($env:CODEWIKI_TEST_OWNER_RECORD, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      [Console]::WriteLine('ready')
      [void][Console]::ReadLine()
    } finally {
      $record.Dispose()
    }
  `;
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, CODEWIKI_TEST_OWNER_RECORD: path },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const lines = createInterface({ input: child.stdout });
  const exited = new Promise<void>((done, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) done();
      else reject(new Error(`Owner-record fixture exited ${code}: ${stderr}`));
    });
  });
  let started: NodeJS.Timeout | undefined;
  const ready = Promise.race([
    once(lines, "line").then(([line]) => { expect(line).toBe("ready"); }),
    exited.then(() => { throw new Error("Owner-record fixture exited before opening the handle"); }),
    new Promise<never>((_, reject) => {
      started = setTimeout(() => {
        child.kill();
        reject(new Error(`Owner-record fixture did not open the handle within ${CHILD_START_MS}ms: ${stderr}`));
      }, CHILD_START_MS);
    }),
  ]).finally(() => clearTimeout(started));
  return {
    ready,
    async close() {
      if (child.exitCode === null) child.stdin.end();
      await exited;
    },
  };
}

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

    const path = join(lockDir, `owner-${mine}.json`);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), pid: 2 ** 30 }));
    const contenders = await Promise.all([
      acquireCrossProcessLock(lockDir, machineLocal),
      acquireCrossProcessLock(lockDir, machineLocal),
    ]);
    const successor = contenders.find((token) => token !== null);
    expect(contenders.filter((token) => token !== null)).toHaveLength(1);
    expect(successor).not.toBe(mine);
    expect(JSON.parse(await readFile(join(lockDir, `owner-${successor}.json`), "utf8")).token).toBe(successor);
  });

  it("contends with a machine-local lease published from the legacy staging name", async () => {
    await mkdir(dirname(lockDir), { recursive: true });
    const staging = await mkdtemp(`${lockDir}.pending-`);
    const token = randomUUID();
    const owner = `owner-${token}.json`;
    await writeFile(join(staging, owner), JSON.stringify({
      pid: process.pid, host: hostname(), startedAt: 1, token, machineLocal: true,
    }));
    await rename(staging, lockDir);

    const opts = { machineLocal: true, waitMs: 0, ttlMs: 1 };
    await expect(withCrossProcessLock(lockDir, async () => "unreachable", { ...opts, onBusy: "busy" }))
      .resolves.toEqual({ ok: false, reason: "busy" });
    expect(await readdir(lockDir)).toEqual([owner]);

    await rename(join(lockDir, owner), join(lockDir, `released-${token}.json`));
    await expect(withCrossProcessLock(lockDir, async () => "acquired", opts)).resolves.toBe("acquired");
    expect(await readdir(dirname(lockDir))).toEqual([]);
  });

  it("leaves a staging path reused by another acquisition after publishing its own lease", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const otherOwner = `owner-${randomUUID()}.json`;
    let reusedRecord = "";
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await fs.rename(from, to);
      // A different writer can claim the newly vacant temporary name.
      await mkdir(String(from));
      reusedRecord = join(String(from), otherOwner);
      await writeFile(reusedRecord, "another staged owner");
    });

    await expect(withCrossProcessLock(lockDir, async () => "acquired", { machineLocal: true })).resolves.toBe("acquired");
    await expect(readFile(reusedRecord, "utf8")).resolves.toBe("another staged owner");
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("allows a new owner after an interrupted private acquisition", async () => {
    const machineLocal = { machineLocal: true, waitMs: 0 };
    const interrupted = Object.assign(new Error("interrupted owner record write"), { code: "EIO" });
    vi.mocked(writeFile).mockRejectedValueOnce(interrupted);
    await expect(withCrossProcessLock(lockDir, async () => "unreachable", machineLocal)).rejects.toBe(interrupted);
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(dirname(lockDir))).toEqual([]);

    // A process that exits before its rename also leaves the canonical
    // lock untouched, even when its private staging directory survives.
    await mkdir(`${lockDir}.pending-abandoned`);
    await expect(withCrossProcessLock(lockDir, async () => "acquired", machineLocal)).resolves.toBe("acquired");
    expect(await readdir(dirname(lockDir))).toEqual(["write.pending-abandoned"]);
  });

  it("finishes a token-marked release after interrupted record removal without waiting for owner death", async () => {
    const machineLocal = { machineLocal: true, waitMs: 0 };
    const interrupted = Object.assign(new Error("interrupted release record removal"), { code: "EIO" });
    vi.mocked(unlink).mockRejectedValueOnce(interrupted);
    await expect(withCrossProcessLock(lockDir, async () => "written", machineLocal)).resolves.toBe("written");
    const [released] = await readdir(lockDir);
    expect(released).toMatch(/^released-/u);
    expect(JSON.parse(await readFile(join(lockDir, released!), "utf8")).pid).toBe(process.pid);
    await expect(withCrossProcessLock(lockDir, async () => "next", machineLocal)).resolves.toBe("next");
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("announces release while a Windows handle denies deletion through every retry", async ({ skip }) => {
    if (process.platform !== "win32") return skip("POSIX permits renaming an open file and has no Windows delete-sharing mode");
    const machineLocal = { machineLocal: true, waitMs: 0 };
    let fixture: ReturnType<typeof holdWindowsOwnerRecord> | undefined;
    let owner = "";
    let marker = "";
    try {
      await withCrossProcessLock(lockDir, async () => {
        const [record] = await readdir(lockDir);
        const { token } = JSON.parse(await readFile(join(lockDir, record!), "utf8"));
        owner = join(lockDir, record!);
        marker = `${lockDir}.released-${token}`;
        fixture = holdWindowsOwnerRecord(owner);
        await fixture.ready;
      }, machineLocal);

      expect(vi.mocked(rename).mock.calls.filter(([from]) => from === owner)).toHaveLength(5);
      expect((await stat(owner)).isFile()).toBe(true);
      expect((await stat(marker)).isFile()).toBe(true);
    } finally {
      await fixture?.close();
    }
    const successor = await acquireCrossProcessLock(lockDir, { ...machineLocal, now: Date.now() + 120_000 });
    expect(successor).not.toBeNull();
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });

    // A delayed announcement for the previous token must leave the successor held.
    await writeFile(marker, "", { flag: "wx" });
    expect(await acquireCrossProcessLock(lockDir, machineLocal)).toBeNull();
    expect(await readdir(lockDir)).toEqual([`owner-${successor}.json`]);
  }, childBudget(1));

  it("remembers a release across bundles when both the rename and marker write fail", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const machineLocal = { machineLocal: true, waitMs: 0 };
    const denied = Object.assign(new Error("release cannot be written"), { code: "EACCES" });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from).startsWith(join(lockDir, "owner-"))) throw denied;
      await fs.rename(from, to);
    });
    vi.mocked(writeFile).mockImplementation(async (path, value, options) => {
      if (String(path).startsWith(`${lockDir}.released-`)) throw denied;
      await fs.writeFile(path, value, options);
    });
    await expect(withCrossProcessLock(lockDir, async () => "written", machineLocal)).resolves.toBe("written");
    expect(await readdir(dirname(lockDir))).toEqual(["write"]);
    expect(await readdir(lockDir)).toEqual([expect.stringMatching(/^owner-/u)]);

    vi.mocked(rename).mockReset();
    vi.resetModules();
    const otherBundle = await import("./cross-process-lock");
    await expect(otherBundle.withCrossProcessLock(lockDir, async () => "next", machineLocal)).resolves.toBe("next");
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("republishes a failed release for a separate process while the owner stays idle", async ({ skip }) => {
    if (process.platform !== "win32") return skip("POSIX permits renaming an open file and has no Windows delete-sharing mode");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const machineLocal = { machineLocal: true, waitMs: 0 };
    let fixture: ReturnType<typeof holdWindowsOwnerRecord> | undefined;
    let owner = "";
    let failures = 0;
    vi.mocked(writeFile).mockImplementation(async (path, value, options) => {
      if (String(path).startsWith(`${lockDir}.released-`) && failures === 0) {
        failures += 1;
        throw Object.assign(new Error("temporary marker write failure"), { code: "EACCES" });
      }
      await fs.writeFile(path, value, options);
    });
    try {
      await withCrossProcessLock(lockDir, async () => {
        const [record] = await readdir(lockDir);
        owner = join(lockDir, record!);
        fixture = holdWindowsOwnerRecord(owner);
        await fixture.ready;
      }, machineLocal);
      expect(vi.mocked(rename).mock.calls.filter(([from]) => from === owner)).toHaveLength(5);
      expect(failures).toBe(1);
    } finally {
      await fixture?.close();
    }

    // The parent makes no more lock calls. Only its scheduled retry can
    // announce the release to this separate Node process.
    await acquireFromAnotherProcess(lockDir);
    expect(await readdir(dirname(lockDir))).toEqual([]);
  }, childBudget(2));

  it("announces a release after the initial write and all six early retries failed", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const denied = Object.assign(new Error("filesystem outage"), { code: "EACCES" });
    const attempts: string[] = [];
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from).startsWith(join(lockDir, "owner-"))) throw denied;
      await fs.rename(from, to);
    });
    // Skip only the owner's seven backoff intervals. Keep the real filesystem
    // and a separate contender, which cannot see the in-process release set.
    for (let i = 0; i < 7; i++) vi.mocked(delay).mockResolvedValueOnce(undefined);
    vi.mocked(writeFile).mockImplementation(async (path, value, options) => {
      if (String(path).startsWith(`${lockDir}.released-`)) {
        attempts.push(String(path));
        if (attempts.length <= 7) throw denied;
      }
      await fs.writeFile(path, value, options);
    });
    await withCrossProcessLock(lockDir, async () => {}, { machineLocal: true, waitMs: 0 });
    await vi.waitFor(() => expect(attempts).toHaveLength(8), { timeout: 5_000 });
    expect(new Set(attempts).size).toBe(1);
    expect(vi.mocked(delay).mock.calls.map(([ms, , options]) => [ms, options?.ref])).toEqual(
      [250, 500, 1000, 2000, 4000, 4000, 4000].map(ms => [ms, false]),
    );
    await acquireFromAnotherProcess(lockDir);
    expect(await readdir(dirname(lockDir))).toEqual([]);
  }, childBudget(1, 5_000));

  it("retries transient Windows directory removal errors", async () => {
    for (const code of ["EBUSY", "EPERM", "ENOTEMPTY"]) {
      vi.mocked(rmdir).mockRejectedValueOnce(Object.assign(new Error("transient removal error"), { code }));
    }
    await expect(withCrossProcessLock(lockDir, async () => "written", { machineLocal: true })).resolves.toBe("written");
    expect(rmdir).toHaveBeenCalledTimes(4);
    await expect(stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a successor's populated lease when an earlier cleanup reaches rmdir late", async () => {
    const machineLocal = { machineLocal: true, waitMs: 0 };
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const delayed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(rmdir).mockImplementationOnce(async (path) => {
      delayed.resolve();
      await resume.promise;
      return fs.rmdir(path);
    });
    const old = withCrossProcessLock(lockDir, async () => "previous write", machineLocal);
    let successor: string | null = null;
    try {
      await Promise.race([delayed.promise, old.then(() => { throw new Error("Release did not reach rmdir"); })]);
      successor = await acquireCrossProcessLock(lockDir, machineLocal);
    } finally {
      resume.resolve();
    }
    expect(await old).toBe("previous write");
    expect(successor).not.toBeNull();
    expect(await readdir(lockDir)).toEqual([`owner-${successor}.json`]);
    expect(await acquireCrossProcessLock(lockDir, machineLocal)).toBeNull();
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

  // COD-327: Windows answers EPERM or EBUSY to mkdir while a released lock
  // directory is still pending deletion. Only that is contention.
  describe("a lock directory Windows refuses to create", () => {
    let restorePlatform: () => void = () => {};
    const onPlatform = (platform: NodeJS.Platform) => {
      const original = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...original, value: platform });
      restorePlatform = () => Object.defineProperty(process, "platform", original);
    };
    afterEach(() => restorePlatform());

    /** mkdir of the lock directory fails with `code` the first `times` calls (Infinity: always). */
    async function refuse(code: string, times: number, then?: () => Promise<void>) {
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const refusals = { count: 0 };
      vi.mocked(mkdir).mockImplementation(async (path, options) => {
        if (String(path) === lockDir && refusals.count < times) {
          refusals.count += 1;
          throw Object.assign(new Error(`${code}: operation not permitted, mkdir '${lockDir}'`), { code });
        }
        if (String(path) === lockDir) await then?.();
        return actual.mkdir(path, options);
      });
      return refusals;
    }

    it.each(["EPERM", "EBUSY"])("waits through %s while the released directory is still there", async (code) => {
      onPlatform("win32");
      // The directory a release left pending deletion; it goes once Windows lets it.
      await mkdir(lockDir, { recursive: true });
      const refusals = await refuse(code, 2, () => rm(lockDir, { recursive: true, force: true }));
      await expect(acquireCrossProcessLock(lockDir)).resolves.toBeNull();
      await expect(withCrossProcessLock(lockDir, async () => "held")).resolves.toBe("held");
      expect(refusals.count).toBe(2);
    });

    it("surfaces EPERM with no directory to contend with, and never runs the work unlocked", async () => {
      onPlatform("win32");
      // An ACL that allows the parent and denies the lock directory itself.
      await refuse("EPERM", Infinity);
      const work = vi.fn(async () => "unlocked");
      const proceed = vi.fn();
      await expect(withCrossProcessLock(lockDir, work, { waitMs: 50, onBusy: { proceed } })).rejects.toMatchObject({ code: "EPERM" });
      await expect(withCrossProcessLock(lockDir, work, { waitMs: 50, onBusy: "busy" })).rejects.toMatchObject({ code: "EPERM" });
      expect(work).not.toHaveBeenCalled();
      expect(proceed).not.toHaveBeenCalled();
    });

    it("surfaces the error when the directory is still pending deletion at the deadline", async () => {
      onPlatform("win32");
      await mkdir(lockDir, { recursive: true });
      await refuse("EPERM", Infinity);
      const work = vi.fn(async () => "unlocked");
      const proceed = vi.fn();
      await expect(withCrossProcessLock(lockDir, work, { waitMs: 50, onBusy: { proceed } })).rejects.toMatchObject({ code: "EPERM" });
      expect(work).not.toHaveBeenCalled();
      expect(proceed).not.toHaveBeenCalled();
    });

    it("surfaces EPERM at once outside Windows", async () => {
      onPlatform("linux");
      await mkdir(lockDir, { recursive: true });
      await refuse("EPERM", Infinity);
      await expect(acquireCrossProcessLock(lockDir)).rejects.toMatchObject({ code: "EPERM" });
    });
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
