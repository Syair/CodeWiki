import { describe, expect, it } from "vitest";
import { buildForest, filterPages } from "./sidebar";
import type { PageSummary } from "@/lib/wiki/read";

function page(p: Partial<PageSummary> & { slug: string }): PageSummary {
  return {
    id: p.slug,
    slug: p.slug,
    title: p.title ?? p.slug,
    type: p.type ?? "module",
    parent: p.parent ?? null,
    generatedAt: null,
  };
}

describe("buildForest", () => {
  it("nests children under their parent and leaves the rest as roots", () => {
    const pages = [
      page({ slug: "area", type: "overview" }),
      page({ slug: "child", parent: "area" }),
      page({ slug: "loner" }),
    ];

    const { roots, childrenByParent } = buildForest(pages);

    expect(roots.map((p) => p.slug)).toEqual(["area", "loner"]);
    expect(childrenByParent.get("area")?.map((p) => p.slug)).toEqual(["child"]);
  });

  it("treats a page whose parent id is absent as a root", () => {
    // Pre-migration pages, and pages orphaned by a delete, must stay reachable.
    const { roots } = buildForest([page({ slug: "orphan", parent: "gone" })]);
    expect(roots.map((p) => p.slug)).toEqual(["orphan"]);
  });

  it("orders roots and siblings by type then title", () => {
    const pages = [
      page({ slug: "root", type: "overview" }),
      page({ slug: "z-glossary", type: "glossary", parent: "root" }),
      page({ slug: "b-flow", type: "flow", parent: "root" }),
      page({ slug: "a-module", type: "module", parent: "root" }),
      page({ slug: "second-root", type: "flow" }),
    ];

    const { roots, childrenByParent } = buildForest(pages);

    expect(roots.map((p) => p.slug)).toEqual(["root", "second-root"]);
    expect(childrenByParent.get("root")?.map((p) => p.slug)).toEqual([
      "b-flow",
      "a-module",
      "z-glossary",
    ]);
  });

  it("does not mutate the pages it was given", () => {
    // It is memoized on `pages` identity now, so re-sorting the caller's array
    // in place would make a second call disagree with the first.
    const pages = [
      page({ slug: "b", type: "module" }),
      page({ slug: "a", type: "overview" }),
    ];
    const before = pages.map((p) => p.slug);

    buildForest(pages);

    expect(pages.map((p) => p.slug)).toEqual(before);
  });
});

describe("filterPages", () => {
  it("matches titles case-insensitively and retains each matching ancestor", () => {
    const pages = [
      page({ slug: "area", title: "Payments", type: "overview" }),
      page({ slug: "child", title: "Refund flow", parent: "area" }),
      page({ slug: "grandchild", title: "Audit trail", parent: "child" }),
      page({ slug: "other", title: "Billing", type: "flow" }),
    ];

    const result = filterPages(pages, "AUDIT");

    expect(result.pages.map((p) => p.slug)).toEqual(["area", "child", "grandchild"]);
    expect(result.matchedCount).toBe(1);
    expect(result.expandedAncestors).toEqual(new Set(["child", "area"]));
  });

  it("returns the original forest contents and no forced expansion for an empty query", () => {
    const pages = [page({ slug: "a" }), page({ slug: "b" })];

    const result = filterPages(pages, "   ");

    expect(result.pages).toEqual(pages);
    expect(result.pages).not.toBe(pages);
    expect(result.matchedCount).toBe(2);
    expect(result.expandedAncestors).toEqual(new Set());
  });

  it("returns no visible pages when there are no title matches", () => {
    const result = filterPages([page({ slug: "a", title: "Alpha" })], "missing");

    expect(result.pages).toEqual([]);
    expect(result.matchedCount).toBe(0);
    expect(result.expandedAncestors).toEqual(new Set());
  });
});
