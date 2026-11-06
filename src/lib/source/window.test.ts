import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_BYTES,
  MAX_LINES,
  openSourceWindow,
  parseLineRange,
  readCappedSourceFile,
  readSourceText,
  resolveRealRoot,
  type CappedSourceFile,
  type OpenSourceWindowResult,
  type ReadCappedSourceFileResult,
  type SourceWindow,
} from "./window";
import type { Reference } from "@/lib/wiki/page/schema";
import { scratchDir } from "@/test/scratch-dir";

/** Unwrap an ok result or fail the test with the error. */
function win(result: OpenSourceWindowResult): SourceWindow {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.window;
}

/** Unwrap an ok gated read or fail the test with the error. */
function file(result: ReadCappedSourceFileResult): CappedSourceFile {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.file;
}

/** A locator stub: pretend every symbol lives at `line`. */
const at = (line: number | null) => async () => line;

describe("parseLineRange", () => {
  it('parses "N-M"', () => {
    expect(parseLineRange("3-7")).toEqual([3, 7]);
  });

  it("returns undefined for malformed input (degrades to whole-file)", () => {
    expect(parseLineRange("3")).toBeUndefined();
    expect(parseLineRange("3-")).toBeUndefined();
    expect(parseLineRange("a-b")).toBeUndefined();
    expect(parseLineRange("")).toBeUndefined();
    expect(parseLineRange(null)).toBeUndefined();
    expect(parseLineRange(undefined)).toBeUndefined();
  });
});

describe("openSourceWindow", () => {
  let dir: string;
  /** A directory outside `dir`, holding what a hostile link would aim at. */
  let outside: string;
  /** A link *to* `dir` — the root itself reached through a link. */
  let dirLink: string;
  const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");

  beforeAll(async () => {
    dir = await scratchDir("codewiki-sw-");
    await writeFile(join(dir, "ten.ts"), tenLines, "utf8");
    await writeFile(
      join(dir, "big.ts"),
      Array.from({ length: 1000 }, (_, i) => `const x${i} = ${i};`).join("\n"),
      "utf8",
    );
    // > MAX_BYTES of short lines, so the byte cap bites before the line cap.
    await writeFile(join(dir, "huge.ts"), "y;\n".repeat(100_000), "utf8");
    await mkdir(join(dir, "adir.ts"));

    // Links, the way a cloned repo would ship them. Junctions (dir links) are
    // creatable without elevation on Windows and are plain symlinks elsewhere,
    // so one fixture covers both platforms' escape.
    outside = await scratchDir("codewiki-sw-out-");
    await writeFile(join(outside, "secret.ts"), "PRIVATE KEY", "utf8");
    await symlink(outside, join(dir, "escape"), "junction");

    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "inner.ts"), "inside", "utf8");
    await symlink(join(dir, "sub"), join(dir, "inward"), "junction");

    dirLink = join(
      await scratchDir("codewiki-sw-link-"),
      "root",
    );
    await symlink(dir, dirLink, "junction");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(dirLink, { recursive: true, force: true });
  });

  describe("containment and gating (unskippable, before I/O)", () => {
    it("rejects absolute paths", async () => {
      const r = await openSourceWindow({ path: join(dir, "ten.ts") }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "escapes-root" });
    });

    it("rejects NUL bytes", async () => {
      const r = await openSourceWindow({ path: "a\0b.ts" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "escapes-root" });
    });

    it("rejects traversal out of the root", async () => {
      for (const path of ["../outside.ts", "sub/../../outside.ts"]) {
        const r = await openSourceWindow({ path }, { cwd: dir });
        expect(r).toMatchObject({ ok: false, code: "escapes-root" });
      }
    });

    it("rejects a path whose link target leaves the root", async () => {
      // The extension allowlist sees the *link's* name (".ts"), and the
      // lexical resolve stays inside the root — only the real path escapes.
      const r = await openSourceWindow({ path: "escape/secret.ts" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "escapes-root" });
      expect(JSON.stringify(r)).not.toContain("PRIVATE KEY");
    });

    it("still reads through a link that stays inside the root", async () => {
      const w = win(await openSourceWindow({ path: "inward/inner.ts" }, { cwd: dir }));
      expect(w.body).toBe("inside");
    });

    it("accepts a cwd that is itself reached through a link", async () => {
      const w = win(await openSourceWindow({ path: "ten.ts" }, { cwd: dirLink }));
      expect(w.body).toBe(tenLines);
    });

    it("accepts a cwd that is not already canonical", async () => {
      // `tmpdir()` hands back an 8.3 short path on Windows and a symlinked
      // /var/folders on macOS, and callers pass their cwd verbatim — so the
      // root has to be canonicalized alongside the file, never the file alone.
      const rawDir = await scratchDir("codewiki-sw-raw-");
      try {
        await writeFile(join(rawDir, "f.ts"), "raw", "utf8");
        const w = win(await openSourceWindow({ path: "f.ts" }, { cwd: rawDir }));
        expect(w.body).toBe("raw");
      } finally {
        await rm(rawDir, { recursive: true, force: true });
      }
    });

    it("rejects disallowed extensions before reading", async () => {
      const r = await openSourceWindow({ path: "secrets.pem" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "extension-not-allowed" });
    });

    it("opens the module-format TypeScript files drift parses and a Page can cite", async () => {
      for (const name of ["esm.mts", "cjs.cts"]) {
        await writeFile(join(dir, name), `export const ${name.slice(0, 3)} = 1;`, "utf8");
        const w = win(await openSourceWindow({ path: name }, { cwd: dir }));
        expect(w.body).toContain("export const");
      }
    });

    it("maps ENOENT to not-found", async () => {
      const r = await openSourceWindow({ path: "nope.ts" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "not-found" });
    });

    it("maps EISDIR to is-directory", async () => {
      const r = await openSourceWindow({ path: "adir.ts" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "is-directory" });
    });

    it("accepts a cwd given with forward slashes (e.g. CODEWIKI_TARGET on Windows)", async () => {
      const r = await openSourceWindow(
        { path: "ten.ts" },
        { cwd: dir.split("\\").join("/") },
      );
      expect(r.ok).toBe(true);
    });
  });

  describe("windowing", () => {
    it("returns the whole file when neither symbol nor lines are given", async () => {
      const w = win(await openSourceWindow({ path: "ten.ts" }, { cwd: dir }));
      expect(w).toMatchObject({
        startLine: 1,
        endLine: 10,
        totalLines: 10,
        truncated: false,
        byteCapped: false,
        symbolLine: null,
        body: tenLines,
      });
    });

    it("clamps an explicit range and flags the cut", async () => {
      const w = win(
        await openSourceWindow({ path: "ten.ts", lines: [3, 99] }, { cwd: dir }),
      );
      expect(w).toMatchObject({ startLine: 3, endLine: 10, truncated: true });
      expect(w.body).toBe("line 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10");
    });

    it("explicit lines win over symbol — the locator is never called", async () => {
      let called = false;
      const w = win(
        await openSourceWindow(
          { path: "ten.ts", symbol: "x", lines: [2, 4] },
          {
            cwd: dir,
            locateSymbol: async () => {
              called = true;
              return 1;
            },
          },
        ),
      );
      expect(called).toBe(false);
      expect(w).toMatchObject({ startLine: 2, endLine: 4, symbolLine: null });
    });

    it("anchors a window around a resolved symbol: 5 above, 30 below", async () => {
      const w = win(
        await openSourceWindow(
          { path: "big.ts", symbol: "x500" },
          { cwd: dir, locateSymbol: at(500) },
        ),
      );
      expect(w).toMatchObject({
        symbolLine: 500,
        startLine: 495,
        endLine: 530,
        truncated: true,
      });
    });

    it("clamps the symbol window at the top of the file", async () => {
      const w = win(
        await openSourceWindow(
          { path: "ten.ts", symbol: "x" },
          { cwd: dir, locateSymbol: at(2) },
        ),
      );
      expect(w).toMatchObject({ startLine: 1, endLine: 10 });
    });

    it("degrades to whole-file when the symbol does not resolve", async () => {
      const w = win(
        await openSourceWindow(
          { path: "ten.ts", symbol: "ghost" },
          { cwd: dir, locateSymbol: at(null) },
        ),
      );
      expect(w).toMatchObject({
        symbolLine: null,
        startLine: 1,
        endLine: 10,
        truncated: false,
      });
    });

    it("declines symbols over 256 chars without calling the locator", async () => {
      let called = false;
      const w = win(
        await openSourceWindow(
          { path: "ten.ts", symbol: "s".repeat(257) },
          {
            cwd: dir,
            locateSymbol: async () => {
              called = true;
              return 1;
            },
          },
        ),
      );
      expect(called).toBe(false);
      expect(w).toMatchObject({ symbolLine: null, startLine: 1, endLine: 10 });
    });
  });

  describe("caps and truncation accounting", () => {
    it("hard-caps the window at MAX_LINES", async () => {
      const w = win(await openSourceWindow({ path: "big.ts" }, { cwd: dir }));
      expect(w.endLine - w.startLine + 1).toBe(MAX_LINES);
      expect(w).toMatchObject({ startLine: 1, endLine: 600, truncated: true, byteCapped: false });
    });

    it("applies the byte cap before line-splitting and flags it distinctly", async () => {
      const w = win(await openSourceWindow({ path: "huge.ts" }, { cwd: dir }));
      expect(w.byteCapped).toBe(true);
      expect(w.truncated).toBe(true);
      // totalLines counts the capped text, not the file on disk.
      expect(w.totalLines).toBeLessThanOrEqual(Math.ceil(MAX_BYTES / 3) + 1);
    });

    it("an out-of-range explicit start yields an empty, truncated window", async () => {
      const w = win(
        await openSourceWindow({ path: "ten.ts", lines: [50, 60] }, { cwd: dir }),
      );
      expect(w.body).toBe("");
      expect(w.truncated).toBe(true);
    });
  });

  describe("interface ergonomics", () => {
    it("accepts a Reference as-is (structural request)", async () => {
      const ref: Reference = { kind: "lines", path: "ten.ts", lines: [2, 3] };
      const w = win(await openSourceWindow(ref, { cwd: dir }));
      expect(w.body).toBe("line 2\nline 3");
    });

    it("normalizes the echoed path to POSIX separators", async () => {
      const w = win(await openSourceWindow({ path: "ten.ts" }, { cwd: dir }));
      expect(w.path).toBe("ten.ts");
      expect(w.ext).toBe(".ts");
    });
  });

  describe("readCappedSourceFile (the shared gated read)", () => {
    it("returns the uncapped raw text plus one capped line split", async () => {
      const f = file(await readCappedSourceFile("ten.ts", { cwd: dir }));
      expect(f.raw).toBe(tenLines);
      expect(f.lines).toEqual(tenLines.split("\n"));
      expect(f.byteCapped).toBe(false);
      expect(f.ext).toBe(".ts");
    });

    it("caps lines to the byte-capped text while raw stays whole", async () => {
      const f = file(await readCappedSourceFile("huge.ts", { cwd: dir }));
      expect(f.byteCapped).toBe(true);
      expect(f.raw.length).toBeGreaterThan(MAX_BYTES);
      expect(f.lines.join("\n").length).toBeLessThanOrEqual(MAX_BYTES);
    });

    it("keeps every gate with a hoisted realRoot", async () => {
      const realRoot = await resolveRealRoot(dir);
      const escape = await readCappedSourceFile("escape/secret.ts", { cwd: dir, realRoot });
      expect(escape).toMatchObject({ ok: false, code: "escapes-root" });
      expect(JSON.stringify(escape)).not.toContain("PRIVATE KEY");
      const traversal = await readCappedSourceFile("../outside.ts", { cwd: dir, realRoot });
      expect(traversal).toMatchObject({ ok: false, code: "escapes-root" });
      const denied = await readCappedSourceFile("secrets.pem", { cwd: dir, realRoot });
      expect(denied).toMatchObject({ ok: false, code: "extension-not-allowed" });
      expect((await readCappedSourceFile("ten.ts", { cwd: dir, realRoot })).ok).toBe(true);
    });

    it("hoisted realRoot matches per-call resolution for a cwd reached through a link", async () => {
      const realRoot = await resolveRealRoot(dirLink);
      const f = file(await readCappedSourceFile("ten.ts", { cwd: dirLink, realRoot }));
      expect(f.raw).toBe(tenLines);
    });
  });

  describe("readSourceText (the whole-text read for parsing)", () => {
    it("returns the whole text of a file within the limit", async () => {
      expect(await readSourceText("ten.ts", { cwd: dir, maxBytes: tenLines.length })).toEqual({
        ok: true,
        text: tenLines,
      });
    });

    it("leaves a file past the limit unread and says how large it is", async () => {
      const size = "y;\n".length * 100_000;
      expect(await readSourceText("huge.ts", { cwd: dir, maxBytes: size - 1 })).toEqual({
        ok: true,
        text: null,
        bytes: size,
      });
    });

    it("keeps every gate the windowed read keeps", async () => {
      const realRoot = await resolveRealRoot(dir);
      const opts = { cwd: dir, realRoot, maxBytes: MAX_BYTES };
      const escape = await readSourceText("escape/secret.ts", opts);
      expect(escape).toMatchObject({ ok: false, code: "escapes-root" });
      expect(JSON.stringify(escape)).not.toContain("PRIVATE KEY");
      expect(await readSourceText("../outside.ts", opts)).toMatchObject({ ok: false, code: "escapes-root" });
      expect(await readSourceText("secrets.pem", opts)).toMatchObject({ ok: false, code: "extension-not-allowed" });
      expect(await readSourceText("nope.ts", opts)).toMatchObject({ ok: false, code: "not-found" });
      expect(await readSourceText("adir.ts", opts)).toMatchObject({ ok: false, code: "is-directory" });
      expect(await readSourceText("inward/inner.ts", opts)).toEqual({ ok: true, text: "inside" });
    });
  });

  describe("real symbol resolution (default locator)", () => {
    it("anchors on a named function through tree-sitter", async () => {
      const src = [
        "// header",
        "const pad = 1;",
        "",
        "export function target() {",
        "  return pad;",
        "}",
        "",
        ...Array.from({ length: 60 }, (_, i) => `const t${i} = ${i};`),
      ].join("\n");
      await writeFile(join(dir, "real.ts"), src, "utf8");

      const w = win(
        await openSourceWindow({ path: "real.ts", symbol: "target" }, { cwd: dir }),
      );
      expect(w.symbolLine).toBe(4);
      expect(w.startLine).toBe(1);
      expect(w.endLine).toBe(34);
      expect(w.body.split("\n")[w.symbolLine! - w.startLine]).toContain(
        "export function target()",
      );
    });
  });
});
