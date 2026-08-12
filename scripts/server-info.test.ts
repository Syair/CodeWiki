import { describe, expect, it } from "vitest";
import {
  lstat,
  mkdtemp,
  readFile,
  rename as renameReal,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// The runtime helper is shipped as part of the npm `bin` payload.
import { clearOwnedServerInfoFile, writeServerInfoFile } from "../bin/server-info.mjs";

const mode = (path: string): Promise<number> => stat(path).then((s) => s.mode & 0o777);

async function tempDestination(): Promise<{ root: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), "codewiki-server-info-"));
  return { root, path: join(root, "server.json") };
}

describe("CLI server discovery writer", () => {
  it("keeps a newer live instance's record when the older instance exits", async () => {
    const { root, path } = await tempDestination();
    try {
      const older = { pid: 201, ownerToken: "owner-older", localToken: "token-older" };
      const newer = { pid: 202, ownerToken: "owner-newer", localToken: "token-newer" };

      await writeServerInfoFile(path, older);
      await writeServerInfoFile(path, newer);

      expect(clearOwnedServerInfoFile(path, older.ownerToken)).toBe(false);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(newer);

      expect(clearOwnedServerInfoFile(path, newer.ownerToken)).toBe(true);
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("publishes a POSIX record with mode 0600", async () => {
    const { root, path } = await tempDestination();
    try {
      await writeServerInfoFile(path, { pid: 101, localToken: "token-a" }, { platform: "linux" });
      expect(await mode(path)).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: 101 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("tightens an existing 0644 record before replacement is visible", async () => {
    const { root, path } = await tempDestination();
    try {
      await writeFile(path, '{"pid":100,"localToken":"old"}', { mode: 0o644 });
      expect(await mode(path)).toBe(0o644);
      await writeServerInfoFile(path, { pid: 102, localToken: "token-b" }, { platform: "linux" });
      expect(await mode(path)).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: 102 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("has a private complete temp and an old complete target at publish time", async () => {
    const { root, path } = await tempDestination();
    try {
      const oldRecord = { pid: 110, localToken: "old-token" };
      const newRecord = { pid: 111, localToken: "new-token" };
      await writeFile(path, JSON.stringify(oldRecord), { mode: 0o644 });
      let sawBeforePublish = false;
      let sawAfterPublish = false;
      const fs = {
        rename: async (from: string, to: string) => {
          if (to === path) {
            expect(await mode(from)).toBe(0o600);
            expect(JSON.parse(await readFile(from, "utf8"))).toEqual(newRecord);
            expect(JSON.parse(await readFile(path, "utf8"))).toEqual(oldRecord);
            sawBeforePublish = true;
          }
          await renameReal(from, to);
          if (to === path) {
            expect(await mode(path)).toBe(0o600);
            expect(JSON.parse(await readFile(path, "utf8"))).toEqual(newRecord);
            sawAfterPublish = true;
          }
        },
      };
      await writeServerInfoFile(path, newRecord, { platform: "linux", fs });
      expect(sawBeforePublish).toBe(true);
      expect(sawAfterPublish).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("keeps concurrent POSIX writers at complete JSON and mode 0600", async () => {
    const { root, path } = await tempDestination();
    try {
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          writeServerInfoFile(
            path,
            { pid: 200 + index, localToken: `concurrent-${index}` },
            { platform: "linux" },
          ),
        ),
      );
      expect(await mode(path)).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
        pid: expect.any(Number),
        localToken: expect.stringMatching(/^concurrent-/),
      });
      expect((await readdir(dirname(path))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("keeps a symlink destination contained to the discovery directory", async () => {
    const { root, path } = await tempDestination();
    const outside = join(root, "outside.json");
    try {
      await writeFile(outside, '{"pid":999,"localToken":"outside"}', { mode: 0o644 });
      await symlink(outside, path);
      await writeServerInfoFile(path, { pid: 103, localToken: "token-c" }, { platform: "linux" });

      expect((await lstat(path)).isSymbolicLink()).toBe(false);
      expect(await mode(path)).toBe(0o600);
      expect(JSON.parse(await readFile(outside, "utf8"))).toMatchObject({ pid: 999 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans a failed publish temp while preserving the old record", async () => {
    const { root, path } = await tempDestination();
    try {
      await writeFile(path, '{"pid":104,"localToken":"old"}', { mode: 0o644 });
      const failingFs = {
        rename: async () => {
          throw Object.assign(new Error("disk full"), { code: "EIO" });
        },
      };
      await expect(
        writeServerInfoFile(path, { pid: 105, localToken: "token-d" }, { platform: "linux", fs: failingFs }),
      ).rejects.toMatchObject({ code: "EIO" });
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: 104 });
      expect((await readdir(dirname(path))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not remove another writer's temp on a wx collision", async () => {
    const { root, path } = await tempDestination();
    const temp = join(dirname(path), `.${basename(path)}.fixed.tmp`);
    try {
      await writeFile(temp, "another writer's complete record", { mode: 0o600 });
      await expect(
        writeServerInfoFile(path, { pid: 120, localToken: "collision" }, { tempId: "fixed" }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFile(temp, "utf8")).toBe("another writer's complete record");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the Windows replacement fallback without chmod", async () => {
    const { root, path } = await tempDestination();
    const calls: string[] = [];
    try {
      await writeFile(path, '{"pid":106,"localToken":"old"}', { mode: 0o644 });
      let first = true;
      const fs = {
        chmod: async () => {
          calls.push("chmod");
        },
        rename: async (from: string, to: string) => {
          if (first && to === path) {
            first = false;
            throw Object.assign(new Error("destination exists"), { code: "EEXIST" });
          }
          return renameReal(from, to);
        },
      };
      await writeServerInfoFile(path, { pid: 107, localToken: "token-e" }, { platform: "win32", fs });
      expect(calls).toEqual([]);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: 107 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

});
