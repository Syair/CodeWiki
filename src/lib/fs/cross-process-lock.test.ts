import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
    const root = await mkdtemp(join(tmpdir(), "codewiki-process-lock-"));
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
