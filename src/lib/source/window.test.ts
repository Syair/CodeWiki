import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_BYTES,
  MAX_LINES,
  openSourceWindow,
  parseLineRange,
  type OpenSourceWindowResult,
  type SourceWindow,
} from "./window";
import type { Reference } from "@/lib/wiki/schema";

/** Unwrap an ok result or fail the test with the error. */
function win(result: OpenSourceWindowResult): SourceWindow {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.window;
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
  const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-sw-")));
    await writeFile(join(dir, "ten.ts"), tenLines, "utf8");
    await writeFile(
      join(dir, "big.ts"),
      Array.from({ length: 1000 }, (_, i) => `const x${i} = ${i};`).join("\n"),
      "utf8",
    );
    // > MAX_BYTES of short lines, so the byte cap bites before the line cap.
    await writeFile(join(dir, "huge.ts"), "y;\n".repeat(100_000), "utf8");
    await mkdir(join(dir, "adir.ts"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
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

    it("rejects disallowed extensions before reading", async () => {
      const r = await openSourceWindow({ path: "secrets.pem" }, { cwd: dir });
      expect(r).toMatchObject({ ok: false, code: "extension-not-allowed" });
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
