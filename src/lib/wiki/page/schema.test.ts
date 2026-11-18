import { describe, it, expect } from "vitest";
import {
  FrontmatterSchema,
  ReferenceSchema,
  referenceOfUnitKey,
  referenceUnitKey,
  roleOf,
  type ReferenceAnchor,
} from "./schema";

describe("referenceOfUnitKey", () => {
  it("reads back the anchor of every kind of citation unit", () => {
    const anchors: ReferenceAnchor[] = [
      { kind: "file", path: "src/auth.ts" },
      { kind: "symbol", path: "src/auth.ts", symbol: "login" },
      { kind: "symbol", path: "src/shapes.ts", symbol: "Shape.area" },
      { kind: "lines", path: "docs/setup.md", lines: [12, 40] },
    ];
    for (const anchor of anchors) {
      expect(referenceOfUnitKey(referenceUnitKey(anchor))).toEqual(anchor);
    }
  });
});

describe("roleOf", () => {
  it("returns the explicit role when present", () => {
    // An `overview`-typed page carrying an explicit role is NOT treated as an
    // Area — this is the seam that lets a Category page reuse the overview lens.
    expect(roleOf({ type: "overview", role: "category" })).toBe("category");
    expect(roleOf({ type: "overview", role: "content" })).toBe("content");
    expect(roleOf({ type: "module", role: "area" })).toBe("area");
  });

  it("infers area for a legacy overview so pre-role pages behave unchanged", () => {
    expect(roleOf({ type: "overview" })).toBe("area");
    expect(roleOf({ type: "overview", role: null })).toBe("area");
  });

  it("infers content for every other type", () => {
    expect(roleOf({ type: "flow" })).toBe("content");
    expect(roleOf({ type: "module" })).toBe("content");
    expect(roleOf({ type: "glossary" })).toBe("content");
  });
});

describe("FrontmatterSchema sha stamps", () => {
  it("keeps a page readable when its sha is not a git object name", () => {
    // Deliberately permissive, and load-bearing: a schema failure here does
    // not just drop the stamp — the page throws at compile and falls out of
    // every sweep. The shape of a sha is enforced where a bad one can do harm
    // instead, at the GitPort, which refuses to put a non-sha on a `git` argv
    // (see the injection test in src/lib/git.test.ts). Tightening this field
    // means dealing with page readability first.
    for (const sha of ["old0000", "a", "--output=/tmp/pwned"]) {
      const parsed = FrontmatterSchema.safeParse({
        title: "T",
        type: "flow",
        generated_at_sha: sha,
        verified_at_sha: sha,
      });
      expect(parsed.success).toBe(true);
    }
  });
});

describe("ReferenceSchema Location commits", () => {
  it("keeps located_at on every kind, and requires nothing new", () => {
    for (const ref of [
      { kind: "symbol", path: "src/a.ts", symbol: "a" },
      { kind: "lines", path: "src/a.ts", lines: [1, 2] },
      { kind: "file", path: "src/a.ts" },
    ]) {
      expect(ReferenceSchema.parse(ref)).toEqual(ref);
      expect(ReferenceSchema.parse({ ...ref, located_at: "abc123456789" })).toEqual({
        ...ref,
        located_at: "abc123456789",
      });
      expect(ReferenceSchema.safeParse({ ...ref, located_at: "" }).success).toBe(false);
    }
  });
});
