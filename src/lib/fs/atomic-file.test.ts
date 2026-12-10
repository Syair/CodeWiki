import { describe, expect, it, vi } from "vitest";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { scratchDir } from "@/test/scratch-dir";

describe("atomicReplace", () => {
  it("retries transient Windows rename contention", async () => {
    let attempts = 0;
    const rename = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = Object.assign(new Error("rename busy"), { code: "EPERM" });
        throw error;
      }
    });

    await atomicReplace("/wiki/index.json", "{}\n", { ops: {
      writeFile: async () => {},
      sync: async () => {},
      rename,
      unlink: async () => {},
      randomId: () => "test-id",
    } });

    expect(rename).toHaveBeenCalledTimes(3);
  });

  it("removes its staging file when publish fails", async () => {
    const writeFileOp = vi.fn(async () => {});
    const sync = vi.fn(async () => {});
    const rename = vi.fn(async () => {
      throw new Error("rename failed");
    });
    const unlink = vi.fn(async () => {});

    await expect(
      atomicReplace("/wiki/index.json", "{}\n", { ops: {
        writeFile: writeFileOp,
        sync,
        rename,
        unlink,
        randomId: () => "test-id",
      } }),
    ).rejects.toThrow("rename failed");

    expect(writeFileOp).toHaveBeenCalledWith(
      "/wiki/index.json.test-id.tmp",
      "{}\n",
      { encoding: "utf8", flag: "wx" },
    );
    expect(unlink).toHaveBeenCalledWith("/wiki/index.json.test-id.tmp");
  });

  it("rechecks the guard before retrying a transient rename failure", async () => {
    const rename = vi.fn(async () => {
      throw Object.assign(new Error("rename busy"), { code: "EPERM" });
    });
    const beforeRename = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("review changed"));
    const unlink = vi.fn(async () => {});
    await expect(atomicReplace("/wiki/index.json", "{}\n", {
      ops: { writeFile: async () => {}, sync: async () => {}, rename, unlink, randomId: () => "test-id" },
      beforeRename,
    })).rejects.toThrow("review changed");
    expect(beforeRename).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(unlink).toHaveBeenCalledTimes(1);
  });

  it("flushes the staged bytes to disk before the rename publishes them", async () => {
    // A rename that outruns the data blocks publishes a torn file on a crash,
    // so the sync must land between the write and the rename — not after it.
    const order: string[] = [];
    const sync = vi.fn(async () => {
      order.push("sync");
    });

    await atomicReplace("/wiki/index.json", "{}\n", { ops: {
      writeFile: async () => {
        order.push("writeFile");
      },
      sync,
      rename: async () => {
        order.push("rename");
      },
      unlink: async () => {},
      randomId: () => "test-id",
    } });

    expect(sync).toHaveBeenCalledWith("/wiki/index.json.test-id.tmp");
    expect(order).toEqual(["writeFile", "sync", "rename"]);
  });

  it("publishes through the real filesystem with the default ops", async () => {
    // Pins that the default `sync` can actually open and flush the staging file
    // (a wrong open mode would break every wiki write on the real ops path).
    const dir = await scratchDir("atomic-file-");
    try {
      const target = join(dir, "index.json");
      await writeFile(target, "old", "utf8");
      await atomicReplace(target, "new");
      expect(await readFile(target, "utf8")).toBe("new");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "publishes with the requested mode over a more permissive file",
    async () => {
      const dir = await scratchDir("atomic-file-mode-");
      try {
        const target = join(dir, "secrets.json");
        await writeFile(target, "old", { encoding: "utf8", mode: 0o644 });
        await atomicReplace(target, "new", { mode: 0o600 });
        expect(await readFile(target, "utf8")).toBe("new");
        expect((await stat(target)).mode & 0o777).toBe(0o600);
        expect((await readdir(dir)).sort()).toEqual(["secrets.json"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
