import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-rs-")));
    await writeFile(join(dir, "inside.txt"), "content", "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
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
