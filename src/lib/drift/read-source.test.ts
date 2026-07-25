import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readProjectFile, sliceLines } from "./read-source";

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
});

describe("readProjectFile", () => {
  let dir: string;
  /** A directory outside `dir`, holding what a hostile link would aim at. */
  let outside: string;
  /** A link *to* `dir` — the root itself reached through a link. */
  let dirLink: string;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-rs-")));
    await writeFile(join(dir, "inside.txt"), "content", "utf8");

    // Links, the way a cloned repo would ship them. Junctions (dir links) are
    // creatable without elevation on Windows and are plain symlinks elsewhere,
    // so one fixture covers both platforms' escape.
    outside = await realpath(await mkdtemp(join(tmpdir(), "codewiki-rs-out-")));
    await writeFile(join(outside, "secret.txt"), "PRIVATE KEY", "utf8");
    await symlink(outside, join(dir, "escape"), "junction");

    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "inner.txt"), "inside", "utf8");
    await symlink(join(dir, "sub"), join(dir, "inward"), "junction");

    dirLink = join(
      await realpath(await mkdtemp(join(tmpdir(), "codewiki-rs-link-"))),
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
    const rawDir = await mkdtemp(join(tmpdir(), "codewiki-rs-raw-"));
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
});
