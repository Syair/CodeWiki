import { describe, expect, it } from "vitest";
import {
  collectIntentMarkers,
  formatIntentMarkers,
  scanIntentMarkers,
} from "./intent-markers";

describe("scanIntentMarkers", () => {
  it("detects markers in //, #, and block comments with correct line", () => {
    const src = [
      "const a = 1; // TODO: wire it up", // line 1
      "x = 2  # FIXME handle null", // line 2
      "/* HACK: temporary */", // line 3
    ].join("\n");
    expect(scanIntentMarkers("f.ts", src)).toEqual([
      { kind: "TODO", text: "wire it up", file: "f.ts", line: 1 },
      { kind: "FIXME", text: "handle null", file: "f.ts", line: 2 },
      { kind: "HACK", text: "temporary", file: "f.ts", line: 3 },
    ]);
  });

  it("reads a marker on the right line of a multi-line block (JSDoc)", () => {
    const src = ["code();", "/*", " * WHY: cache the result", " */", "more();"].join("\n");
    expect(scanIntentMarkers("f.ts", src)).toEqual([
      { kind: "WHY", text: "cache the result", file: "f.ts", line: 3 },
    ]);
  });

  it("is case-insensitive and anchored to the whole token", () => {
    const src = [
      "// todo: lowercase still counts", // matches (TODO)
      "// NOTEBOOK: not a marker", // mid-word, ignored
      "// see the TODO later", // marker not at comment start, ignored
      "// just a normal comment", // no marker
    ].join("\n");
    expect(scanIntentMarkers("f.ts", src)).toEqual([
      { kind: "TODO", text: "lowercase still counts", file: "f.ts", line: 1 },
    ]);
  });

  it("does not treat :// in a string as a comment", () => {
    expect(scanIntentMarkers("f.ts", `const url = "http://example.com/TODO";`)).toEqual([]);
  });

  it("captures a marker with empty trailing text", () => {
    expect(scanIntentMarkers("f.ts", "// FIXME")).toEqual([
      { kind: "FIXME", text: "", file: "f.ts", line: 1 },
    ]);
  });

  it("honours a custom marker set", () => {
    const src = ["// XXX: danger", "// TODO: ignored now"].join("\n");
    expect(scanIntentMarkers("f.ts", src, { markers: ["XXX"] })).toEqual([
      { kind: "XXX", text: "danger", file: "f.ts", line: 1 },
    ]);
  });
});

describe("collectIntentMarkers", () => {
  it("orders markers by file then line and skips unreadable/unknown files", async () => {
    const sources: Record<string, string> = {
      "b.ts": "// WHY: only one here",
      "a.ts": "// NOTE: first\nconst x = 1;\n// TODO: second",
      "notes.txt": "// TODO: not a source file", // unknown language → skipped
    };
    const markers = await collectIntentMarkers(
      ["b.ts", "a.ts", "notes.txt", "missing.ts"],
      async (p) => {
        if (!(p in sources)) throw new Error("unreadable");
        return sources[p];
      },
    );
    expect(markers).toEqual([
      { kind: "NOTE", text: "first", file: "a.ts", line: 1 },
      { kind: "TODO", text: "second", file: "a.ts", line: 3 },
      { kind: "WHY", text: "only one here", file: "b.ts", line: 1 },
    ]);
  });
});

describe("formatIntentMarkers", () => {
  it("renders a compact file:line [KIND] text bullet list", () => {
    const out = formatIntentMarkers([
      { kind: "WHY", text: "cache it", file: "a.ts", line: 3 },
      { kind: "TODO", text: "", file: "b.ts", line: 9 },
    ]);
    expect(out).toBe("- a.ts:3 [WHY] cache it\n- b.ts:9 [TODO]");
  });
});
