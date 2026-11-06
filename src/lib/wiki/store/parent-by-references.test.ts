import { describe, it, expect } from "vitest";
import { pickParentByReferences } from "./parent-by-references";
import { buildRoutingMap, type PageInput } from "./routing-map";
import type { PageType } from "@/lib/wiki/page/schema";

const page = (
  id: string,
  slug: string,
  title: string,
  type: PageType,
  referencePaths: string[],
): PageInput => ({ id, slug, title, type, parent: null, provenance: "outline", referencePaths });

// C is a hub; D is an orphan that's a subset of C (re-parent, not merge).
// E and F overlap heavily (merge); F is more comprehensive so it survives.
const map = buildRoutingMap([
  page("ID_C", "wiki-layer", "Wiki Layer", "module", [
    "wiki/a.ts",
    "wiki/b.ts",
    "wiki/c.ts",
    "wiki/d.ts",
  ]),
  page("ID_D", "mdx-to-page", "From mdx to page", "flow", ["wiki/a.ts"]),
  page("ID_E", "drift-module", "Drift module", "module", [
    "drift/check.ts",
    "drift/treesitter.ts",
  ]),
  page("ID_F", "drift-planned", "Drift today vs planned", "flow", [
    "drift/check.ts",
    "drift/treesitter.ts",
    "drift/capture.ts",
  ]),
]);

describe("pickParentByReferences", () => {
  it("files a new page under the existing page its citations are a subset of", () => {
    // Refs ⊂ C's references → C is the parent.
    const hit = pickParentByReferences(map, ["wiki/a.ts", "wiki/b.ts"]);
    expect(hit).toMatchObject({ parent: "ID_C" });
    expect(hit!.score).toBe(1);
  });

  it("returns null when nothing clears the subset threshold (stays a root)", () => {
    expect(pickParentByReferences(map, ["unrelated/x.ts", "unrelated/y.ts"])).toBeNull();
  });

  it("returns null for a page that cites no code", () => {
    expect(pickParentByReferences(map, [])).toBeNull();
  });

  it("never files a page under itself (excludeId)", () => {
    // C's own refs are trivially a subset of C; excluding it picks no one else.
    const refs = ["wiki/a.ts", "wiki/b.ts", "wiki/c.ts", "wiki/d.ts"];
    expect(pickParentByReferences(map, refs, { excludeId: "ID_C" })).toBeNull();
  });

  it("honors a custom threshold", () => {
    // Half of these two refs are in C → score 0.5, below the default 0.6.
    expect(pickParentByReferences(map, ["wiki/a.ts", "other/z.ts"])).toBeNull();
    expect(
      pickParentByReferences(map, ["wiki/a.ts", "other/z.ts"], { threshold: 0.5 }),
    ).toMatchObject({ parent: "ID_C" });
  });

  it("auto-filing breaks score ties toward the Area hub too", () => {
    // Same comparator as the consolidation scan: on a tie, the Area beats a
    // content page with a smaller id, so a fresh ad-hoc page lands on its hub.
    const m = buildRoutingMap([
      page("ID_AA", "twin", "Twin content page", "module", ["a.ts"]),
      {
        ...page("ID_ZZ", "hub-area", "Hub area", "overview", ["a.ts", "b.ts"]),
        role: "area",
      },
    ]);
    expect(pickParentByReferences(m, ["a.ts"])).toMatchObject({ parent: "ID_ZZ", score: 1 });
  });
});
