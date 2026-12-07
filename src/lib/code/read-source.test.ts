import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveRepositorySourcePath } from "@/lib/repository-path";
import { scratchDir } from "@/test/scratch-dir";
import {
  MAX_CITED_FILE_BYTES,
  MAX_FILE_CACHE_ENTRIES,
  readProjectFile,
  createFileCache,
  readProjectFileCached,
  sliceLines,
  type ProjectFile,
} from "./read-source";

describe("sliceLines", () => {
  const source = "one\ntwo\nthree\nfour";

  it("slices a 1-based inclusive range", () => {
    expect(sliceLines(source, [2, 3])).toBe("two\nthree");
  });

  it("slices a single line", () => {
    expect(sliceLines(source, [1, 1])).toBe("one");
  });

  it("slices the whole file", () => {
    expect(sliceLines(source, [1, 4])).toBe(source);
  });

  it("returns null when the range starts before line 1", () => {
    expect(sliceLines(source, [0, 2])).toBeNull();
  });

  it("returns null when the range is inverted", () => {
    expect(sliceLines(source, [3, 2])).toBeNull();
  });

  it("returns null when the range runs past the end of the file", () => {
    expect(sliceLines(source, [3, 5])).toBeNull();
  });

  it("counts logical lines correctly at EOF boundaries", () => {
    expect(sliceLines("", [1, 1])).toBeNull();
    expect(sliceLines("last", [1, 1])).toBe("last");
    expect(sliceLines("last", [2, 2])).toBeNull();
    expect(sliceLines("last\n", [1, 1])).toBe("last");
    expect(sliceLines("last\n", [2, 2])).toBeNull();
    expect(sliceLines("first\nlast", [2, 2])).toBe("last");
    expect(sliceLines("first\nlast\n", [2, 2])).toBe("last");
    expect(sliceLines("first\nlast\n", [3, 3])).toBeNull();
  });
});

describe("readProjectFile", () => {
  let dir: string;
  /** A directory outside `dir`, holding what a hostile link would aim at. */
  let outside: string;
  /** A link *to* `dir` — the root itself reached through a link. */
  let dirLink: string;

  beforeAll(async () => {
    dir = await scratchDir("codewiki-rs-");
    await writeFile(join(dir, "inside.txt"), "content", "utf8");

    // Links, the way a cloned repo would ship them. Junctions (dir links) are
    // creatable without elevation on Windows and are plain symlinks elsewhere,
    // so one fixture covers both platforms' escape.
    outside = await scratchDir("codewiki-rs-out-");
    await writeFile(join(outside, "secret.txt"), "PRIVATE KEY", "utf8");
    await symlink(outside, join(dir, "escape"), "junction");

    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "inner.txt"), "inside", "utf8");
    await symlink(join(dir, "sub"), join(dir, "inward"), "junction");

    dirLink = join(
      await scratchDir("codewiki-rs-link-"),
      "root",
    );
    await symlink(dir, dirLink, "junction");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(dirLink, { recursive: true, force: true });
  });

  it("reads a project-relative file", async () => {
    expect(await readProjectFile(dir, "inside.txt")).toEqual({
      kind: "ok",
      text: "content",
    });
  });

  it("reports a missing file", async () => {
    expect(await readProjectFile(dir, "nope.txt")).toEqual({ kind: "missing" });
  });

  it("rejects absolute paths", async () => {
    expect(await readProjectFile(dir, join(dir, "inside.txt"))).toEqual({
      kind: "unsafe-path",
    });
  });

  it("rejects traversal out of the project root", async () => {
    expect(await readProjectFile(dir, "../outside.txt")).toEqual({
      kind: "unsafe-path",
    });
    expect(await readProjectFile(dir, "sub/../../outside.txt")).toEqual({
      kind: "unsafe-path",
    });
  });

  it("rejects a path whose link target leaves the project root", async () => {
    // Lexically `escape/secret.txt` sits inside the root; only the real path
    // escapes, so nothing but a realpath check can catch it.
    expect(await readProjectFile(dir, "escape/secret.txt")).toEqual({
      kind: "unsafe-path",
    });
  });

  it("still reads through a link that stays inside the root", async () => {
    expect(await readProjectFile(dir, "inward/inner.txt")).toEqual({
      kind: "ok",
      text: "inside",
    });
  });

  it("uses the contained target as the scan key and refuses a redirected key at capture", async () => {
    expect(await resolveRepositorySourcePath(dir, "inward/inner.txt")).toEqual({ ok: true, path: "sub/inner.txt" });
    expect(await resolveRepositorySourcePath(dir, "escape/secret.txt")).toMatchObject({ ok: false, error: expect.stringContaining("unsafe") });
    expect(await readProjectFile(dir, "inward/inner.txt", { requireCanonicalPath: true })).toEqual({ kind: "unsafe-path" });
    expect(await readProjectFile(dir, "sub/inner.txt", { requireCanonicalPath: true })).toMatchObject({ kind: "ok" });
  });

  it("accepts a cwd that is itself reached through a link", async () => {
    expect(await readProjectFile(dirLink, "inside.txt")).toEqual({
      kind: "ok",
      text: "content",
    });
  });

  it("accepts a cwd that is not already canonical", async () => {
    // `tmpdir()` hands back an 8.3 short path on Windows and a symlinked
    // /var/folders on macOS, and callers pass their cwd verbatim — so the root
    // has to be canonicalized alongside the file, never the file alone.
    const rawDir = await scratchDir("codewiki-rs-raw-");
    try {
      await writeFile(join(rawDir, "f.txt"), "raw", "utf8");
      expect(await readProjectFile(rawDir, "f.txt")).toEqual({
        kind: "ok",
        text: "raw",
      });
    } finally {
      await rm(rawDir, { recursive: true, force: true });
    }
  });

  it("rejects paths containing NUL", async () => {
    expect(await readProjectFile(dir, "a\0b")).toEqual({ kind: "unsafe-path" });
  });

  it("accepts a cwd given with forward slashes (e.g. CODEWIKI_TARGET on Windows)", async () => {
    expect(await readProjectFile(dir.split("\\").join("/"), "inside.txt")).toEqual({
      kind: "ok",
      text: "content",
    });
  });

  it("accepts a file exactly at the byte budget and rejects the next byte", async () => {
    const exactPath = join(dir, "exact-budget.txt");
    const overPath = join(dir, "over-budget.txt");
    await writeFile(exactPath, Buffer.alloc(MAX_CITED_FILE_BYTES, 0x61));
    // max-1 ASCII bytes plus one two-byte UTF-8 code point: max+1 actual bytes.
    await writeFile(
      overPath,
      Buffer.concat([
        Buffer.alloc(MAX_CITED_FILE_BYTES - 1, 0x61),
        Buffer.from("é", "utf8"),
      ]),
    );

    const exact = await readProjectFile(dir, "exact-budget.txt");
    expect(exact.kind).toBe("ok");
    if (exact.kind === "ok") expect(Buffer.byteLength(exact.text, "utf8")).toBe(MAX_CITED_FILE_BYTES);

    await expect(readProjectFile(dir, "over-budget.txt")).resolves.toEqual({
      kind: "oversized",
      bytes: MAX_CITED_FILE_BYTES + 1,
      limit: MAX_CITED_FILE_BYTES,
    });
  });
});

describe("readProjectFileCached", () => {
  it("bounds repeated sweeps and evicts rejected reads", async () => {
    const files = createFileCache();
    const calls = new Map<string, number>();
    const reader = vi.fn(async (_cwd: string, path: string): Promise<ProjectFile> => {
      calls.set(path, (calls.get(path) ?? 0) + 1);
      if (path === "reject") throw new Error("read failed");
      return { kind: "ok", text: path };
    });

    for (let sweep = 0; sweep < 3; sweep++) {
      for (let i = 0; i < MAX_FILE_CACHE_ENTRIES * 2; i++) {
        await readProjectFileCached("/cwd", `file-${sweep}-${i}`, files, reader);
      }
      expect(files.size).toBeLessThanOrEqual(MAX_FILE_CACHE_ENTRIES);
    }
    // LRU means the oldest path from the first sweep was evicted and reread.
    await readProjectFileCached("/cwd", "file-0-0", files, reader);
    expect(calls.get("file-0-0")).toBe(2);

    await expect(readProjectFileCached("/cwd", "reject", files, reader)).rejects.toThrow(
      "read failed",
    );
    expect(files.has("reject")).toBe(false);
    await expect(readProjectFileCached("/cwd", "reject", files, reader)).rejects.toThrow(
      "read failed",
    );
    expect(calls.get("reject")).toBe(2);
  });
});
