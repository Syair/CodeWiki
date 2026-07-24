import { describe, expect, it } from "vitest";
import { classifyReference, rollUpState, type Probe } from "./classify";
import { contentHash } from "./hash";
import type { ResolvedSymbol } from "./treesitter";
import type { Reference } from "@/lib/wiki/schema";

/**
 * The drift rule, tested in isolation (COD-45): pure `classifyReference` over a
 * fully-resolved probe — no git, no filesystem, no tree-sitter. Every status ×
 * kind × hash/baseline combination lives here; `check.ts` keeps only the I/O
 * wiring smokes.
 */

const fileRef: Reference = { kind: "file", path: "src/a.ts" };
const linesRef = (body_hash?: string): Reference => ({
  kind: "lines",
  path: "src/a.ts",
  lines: [3, 7],
  ...(body_hash ? { body_hash } : {}),
});
const symbolRef = (hashes?: { body_hash?: string; signature_hash?: string }): Reference => ({
  kind: "symbol",
  path: "src/a.ts",
  symbol: "login",
  ...hashes,
});

const resolved = (text: string, signature: string): ResolvedSymbol => ({
  startLine: 1,
  endLine: 5,
  text,
  signature,
});

describe("classifyReference — structural breakage", () => {
  it("unsafe path → broken", () => {
    expect(classifyReference(fileRef, { file: "unsafe-path" })).toMatchObject({
      status: "broken",
      reason: "Path escapes the project root.",
    });
  });
  it("missing file → broken", () => {
    expect(classifyReference(fileRef, { file: "missing" })).toMatchObject({
      status: "broken",
      reason: "File no longer exists.",
    });
  });
  it("lines out of bounds → broken", () => {
    const probe: Probe = { file: "ok", fileChanged: true, detail: { kind: "lines", slice: null } };
    expect(classifyReference(linesRef(), probe).status).toBe("broken");
  });
  it("symbol gone → broken", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: true,
      detail: { kind: "symbol", langSupported: true, resolution: { status: "gone" } },
    };
    expect(classifyReference(symbolRef(), probe).status).toBe("broken");
  });
});

describe("classifyReference — the git optimization (unchanged file is fresh)", () => {
  it("fileChanged === false short-circuits to fresh before inspecting detail", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: false,
      // even a 'skipped' (resolver never ran) and a mismatched-hash line never get inspected
      detail: { kind: "symbol", langSupported: true, resolution: { status: "skipped" } },
    };
    expect(classifyReference(symbolRef({ body_hash: "stale" }), probe)).toMatchObject({
      status: "fresh",
      reason: "File unchanged since generation.",
    });
  });
});

describe("classifyReference — Revalidated file hashes", () => {
  it("uses a whole-file hash as freshness truth when the git baseline is old", () => {
    const text = "current file contents";
    const ref: Reference = {
      kind: "file",
      path: "src/a.ts",
      body_hash: contentHash(text),
    };
    expect(
      classifyReference(ref, {
        file: "ok",
        fileChanged: true,
        detail: { kind: "file", text },
      }).status,
    ).toBe("fresh");
    expect(
      classifyReference(ref, {
        file: "ok",
        fileChanged: true,
        detail: { kind: "file", text: "changed again" },
      }).status,
    ).toBe("stale");
  });
});

describe("classifyReference — file kind", () => {
  it("changed file → stale", () => {
    const probe: Probe = { file: "ok", fileChanged: true, detail: { kind: "file" } };
    expect(classifyReference(fileRef, probe).status).toBe("stale");
  });
  it("no git baseline → unknown", () => {
    const probe: Probe = { file: "ok", fileChanged: null, detail: { kind: "file" } };
    expect(classifyReference(fileRef, probe).status).toBe("unknown");
  });
});

describe("classifyReference — lines kind", () => {
  const slice = "line three\nline four";
  it("hash matches → fresh", () => {
    const probe: Probe = { file: "ok", fileChanged: true, detail: { kind: "lines", slice } };
    expect(classifyReference(linesRef(contentHash(slice)), probe).status).toBe("fresh");
  });
  it("hash mismatch → stale", () => {
    const probe: Probe = { file: "ok", fileChanged: true, detail: { kind: "lines", slice } };
    expect(classifyReference(linesRef("nope"), probe).status).toBe("stale");
  });
  it("no hash + changed file → stale", () => {
    const probe: Probe = { file: "ok", fileChanged: true, detail: { kind: "lines", slice } };
    expect(classifyReference(linesRef(), probe).status).toBe("stale");
  });
  it("no hash + no baseline → unknown", () => {
    const probe: Probe = { file: "ok", fileChanged: null, detail: { kind: "lines", slice } };
    expect(classifyReference(linesRef(), probe).status).toBe("unknown");
  });
});

describe("classifyReference — symbol kind, unsupported language", () => {
  it("changed file → stale", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: true,
      detail: { kind: "symbol", langSupported: false },
    };
    expect(classifyReference(symbolRef(), probe).status).toBe("stale");
  });
  it("no baseline → unknown", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: null,
      detail: { kind: "symbol", langSupported: false },
    };
    expect(classifyReference(symbolRef(), probe).status).toBe("unknown");
  });
});

describe("classifyReference — symbol kind, resolved", () => {
  const body = "function login() { return 1; }";
  const sig = "function login()";
  const probeWith = (fileChanged: boolean | null): Probe => ({
    file: "ok",
    fileChanged,
    detail: {
      kind: "symbol",
      langSupported: true,
      resolution: { status: "resolved", resolved: resolved(body, sig) },
    },
  });

  it("body hash matches → fresh", () => {
    const ref = symbolRef({ body_hash: contentHash(body) });
    expect(classifyReference(ref, probeWith(true)).status).toBe("fresh");
  });
  it("body changed but signature intact → stale (signature intact)", () => {
    const ref = symbolRef({ body_hash: "old", signature_hash: contentHash(sig) });
    expect(classifyReference(ref, probeWith(true))).toMatchObject({
      status: "stale",
      reason: "Symbol body changed since generation (signature intact).",
    });
  });
  it("body and signature changed → stale (both)", () => {
    const ref = symbolRef({ body_hash: "old", signature_hash: "old-sig" });
    expect(classifyReference(ref, probeWith(true))).toMatchObject({
      status: "stale",
      reason: "Symbol signature and body changed since generation.",
    });
  });
  it("no hash + changed file → stale", () => {
    expect(classifyReference(symbolRef(), probeWith(true)).status).toBe("stale");
  });
  it("no hash + no baseline → unknown", () => {
    expect(classifyReference(symbolRef(), probeWith(null)).status).toBe("unknown");
  });
  it("resolver failed → unknown (don't lie when we can't tell)", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: true,
      detail: { kind: "symbol", langSupported: true, resolution: { status: "failed" } },
    };
    expect(classifyReference(symbolRef(), probe).status).toBe("unknown");
  });
});

describe("rollUpState (coarse overview freshness, COD-36)", () => {
  const refs = (...statuses: string[]) =>
    statuses.map((status) => ({ status: status as "fresh" | "stale" | "broken" | "unknown" }));

  it("normal mode takes the worst per-ref status", () => {
    expect(rollUpState(refs("fresh", "stale"))).toBe("stale");
    expect(rollUpState(refs("fresh", "broken", "stale"))).toBe("broken");
    expect(rollUpState(refs("fresh", "fresh"))).toBe("fresh");
  });
  it("coarse mode treats per-citation stale as fresh", () => {
    expect(rollUpState(refs("fresh", "stale", "stale"), true)).toBe("fresh");
  });
  it("coarse mode still surfaces structural breakage", () => {
    expect(rollUpState(refs("stale", "broken"), true)).toBe("broken");
  });
  it("coarse mode keeps unknown", () => {
    expect(rollUpState(refs("stale", "unknown"), true)).toBe("unknown");
  });
  it("empty refs are fresh in both modes", () => {
    expect(rollUpState([])).toBe("fresh");
    expect(rollUpState([], true)).toBe("fresh");
  });
});
