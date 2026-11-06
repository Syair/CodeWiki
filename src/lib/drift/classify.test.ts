import { describe, expect, it } from "vitest";
import { ROLES, roleOf } from "@/lib/wiki/page/schema";
import {
  classifyReference,
  notComparedReason,
  rollUpPageState,
  type NotCompared,
  type Probe,
  type RefStatus,
} from "./classify";
import { contentHash } from "@/lib/code/hash";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import type { Reference } from "@/lib/wiki/page/schema";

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

describe("classifyReference — Checkout behind (ADR-0059)", () => {
  const behind = (value: NotCompared["value"]): NotCompared => ({
    cause: "checkout-behind",
    value,
    commit: "c0ffee1",
  });

  it("leaves a not-compared Reference unknown, with the one reason and no remedy words", () => {
    for (const ref of [fileRef, linesRef("h"), symbolRef({ body_hash: "h" })]) {
      const drift = classifyReference(ref, { file: "not-compared", notCompared: behind("evidence") });
      expect(drift).toEqual({
        ref,
        status: "unknown",
        reason: "Not compared: this Reference's Evidence commit c0ffee1 is newer than this checkout.",
        notCompared: behind("evidence"),
      });
      // The verdict names the remedy, once, from the whole Page.
      expect(drift.reason).not.toMatch(/pull|fetch|regenerate|revalidate|refresh/i);
    }
    expect(notComparedReason(behind("location"))).toBe(
      "Not compared: this Reference's Location commit c0ffee1 is newer than this checkout.",
    );
  });

  it("never sets notCompared on a Reference that was compared", () => {
    const drift = classifyReference(fileRef, { file: "missing" });
    expect(drift.notCompared).toBeUndefined();
  });

  it("rolls up unchanged: Broken outranks a behind Reference, and all behind is unknown", () => {
    const notCompared = classifyReference(fileRef, {
      file: "not-compared",
      notCompared: behind("evidence"),
    });
    const broken = classifyReference(fileRef, { file: "missing" });
    for (const role of ROLES) {
      expect(rollUpPageState([notCompared, broken], role)).toBe("broken");
      expect(rollUpPageState([notCompared, notCompared], role)).toBe("unknown");
    }
  });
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

describe("classifyReference — the git optimization (hash-less refs only)", () => {
  it("fileChanged === false short-circuits a hash-less ref to fresh", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: false,
      // 'skipped' — the orchestrator never ran the resolver; nothing to inspect.
      detail: { kind: "symbol", langSupported: true, resolution: { status: "skipped" } },
    };
    expect(classifyReference(symbolRef(), probe)).toMatchObject({
      status: "fresh",
      reason: "File unchanged since generation.",
    });
  });

  // `git diff <sha>` never lists an untracked or ignored path, so a file git
  // calls "unchanged" may have been rewritten wholesale. A captured hash is
  // the source of truth (ADR-0002) and must be compared anyway.
  it("does NOT trust fileChanged === false over a captured symbol hash", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: false,
      detail: {
        kind: "symbol",
        langSupported: true,
        resolution: {
          status: "resolved",
          resolved: resolved("function login() { return 2; }", "function login()"),
        },
      },
    };
    expect(classifyReference(symbolRef({ body_hash: "captured" }), probe).status).toBe(
      "stale",
    );
  });

  it("does NOT trust fileChanged === false over a captured file hash", () => {
    const ref: Reference = { kind: "file", path: "src/a.ts", body_hash: "captured" };
    const probe: Probe = {
      file: "ok",
      fileChanged: false,
      detail: { kind: "file", text: "rewritten" },
    };
    expect(classifyReference(ref, probe).status).toBe("stale");
  });

  it("does NOT trust fileChanged === false over a captured lines hash", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: false,
      detail: { kind: "lines", slice: "rewritten" },
    };
    expect(classifyReference(linesRef("captured"), probe).status).toBe("stale");
  });

  it("still reports fresh when the captured hash matches an unchanged file", () => {
    const text = "unchanged file contents";
    const ref: Reference = {
      kind: "file",
      path: "src/a.ts",
      body_hash: contentHash(text),
    };
    expect(
      classifyReference(ref, {
        file: "ok",
        fileChanged: false,
        detail: { kind: "file", text },
      }),
    ).toMatchObject({ status: "fresh", reason: "File matches the captured hash." });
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

  // A name matching two declarations used to resolve to whichever came first,
  // so a change to the other one was compared against the wrong hash and
  // reported fresh. Ambiguity is a visible state now, even with a hash.
  it("ambiguous resolution → unknown, never fresh", () => {
    const probe: Probe = {
      file: "ok",
      fileChanged: true,
      detail: { kind: "symbol", langSupported: true, resolution: { status: "ambiguous" } },
    };
    const result = classifyReference(symbolRef({ body_hash: "captured" }), probe);
    expect(result.status).toBe("unknown");
    expect(result.reason).toContain("more than one declaration");
  });
});

describe("rollUpPageState — the Role × Reference-state truth table (COD-167)", () => {
  const refs = (...statuses: RefStatus[]) => statuses.map((status) => ({ status }));

  // Every Role against every interesting Reference-state combination. The only
  // column that differs is a Page whose worst citation is `stale`: that is the
  // entire coarse concession (ADR-0022 COD-36), and it belongs to `area` alone.
  const TABLE: {
    refs: RefStatus[];
    category: RefStatus;
    area: RefStatus;
    content: RefStatus;
  }[] = [
    { refs: [], category: "fresh", area: "fresh", content: "fresh" },
    { refs: ["fresh", "fresh"], category: "fresh", area: "fresh", content: "fresh" },
    { refs: ["fresh", "stale"], category: "stale", area: "fresh", content: "stale" },
    { refs: ["stale", "stale"], category: "stale", area: "fresh", content: "stale" },
    { refs: ["fresh", "unknown"], category: "unknown", area: "unknown", content: "unknown" },
    // Only the coarse Role softens the `stale` away and is left holding
    // `unknown`; a fine-grained page reports the louder `stale`.
    { refs: ["stale", "unknown"], category: "stale", area: "unknown", content: "stale" },
    { refs: ["fresh", "broken"], category: "broken", area: "broken", content: "broken" },
    { refs: ["stale", "broken"], category: "broken", area: "broken", content: "broken" },
    {
      refs: ["fresh", "stale", "unknown", "broken"],
      category: "broken",
      area: "broken",
      content: "broken",
    },
  ];

  for (const row of TABLE) {
    const label = row.refs.length > 0 ? row.refs.join(" + ") : "no references";
    for (const role of ROLES) {
      it(`${role} page with ${label} is ${row[role]}`, () => {
        expect(rollUpPageState(refs(...row.refs), role)).toBe(row[role]);
      });
    }
  }

  it("covers every Role — a new Role must extend the table", () => {
    expect([...ROLES].sort()).toEqual(["area", "category", "content"]);
  });

  it("structural breakage is never softened, at any Role", () => {
    for (const role of ROLES) {
      expect(rollUpPageState(refs("stale", "broken"), role)).toBe("broken");
    }
  });
});

describe("rollUpPageState is the only Page-level roll-up (COD-167)", () => {
  it("derives the coarse policy from the Role a page resolves to", () => {
    // A legacy `overview` page carries no `role` (ADR-0032 migration window) and
    // must still get the Area's coarse treatment, while a stamped `module` page
    // promoted to an Area root gets it on the strength of its Role, not its type.
    const stale = [{ status: "stale" as RefStatus }];
    expect(rollUpPageState(stale, roleOf({ type: "overview" }))).toBe("fresh");
    expect(rollUpPageState(stale, roleOf({ type: "module", role: "area" }))).toBe("fresh");
    expect(rollUpPageState(stale, roleOf({ type: "overview", role: "content" }))).toBe("stale");
    expect(rollUpPageState(stale, roleOf({ type: "module" }))).toBe("stale");
  });
});
