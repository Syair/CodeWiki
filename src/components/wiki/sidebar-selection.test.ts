import { describe, expect, it } from "vitest";
import { activeAncestorSlugs } from "./sidebar-selection";

describe("activeAncestorSlugs", () => {
  it("returns every ancestor that must be expanded to reveal the active page", () => {
    const pages = [
      { id: "category", slug: "category", parent: null },
      { id: "area", slug: "area", parent: "category" },
      { id: "page", slug: "page", parent: "area" },
    ];

    expect(activeAncestorSlugs(pages, "page")).toEqual(
      new Set(["category", "area"]),
    );
  });

  it("stops safely when parent data contains a cycle", () => {
    const pages = [
      { id: "a", slug: "a", parent: "b" },
      { id: "b", slug: "b", parent: "a" },
    ];

    expect(activeAncestorSlugs(pages, "a")).toEqual(new Set(["b"]));
  });
});
