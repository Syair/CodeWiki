import { describe, expect, it } from "vitest";
import type { HostedWikiData } from "./contracts";
import { flattenHostedForest, relatedHostedPages } from "./hosted-reader-data";

describe("hosted reader navigation", () => {
  it("materializes parent-child depth and preserves orphans", () => {
    const pages: HostedWikiData["pages"] = [
      { id: "child", slug: "child", title: "Child", parent: "root" },
      { id: "root", slug: "root", title: "Root", parent: null },
      { id: "orphan", slug: "orphan", title: "Orphan", parent: "missing" },
    ];
    expect(flattenHostedForest(pages).map(({ id, depth }) => [id, depth])).toEqual([
      ["orphan", 0], ["root", 0], ["child", 1],
    ]);
  });

  it("derives related Pages from shared snapshot References", () => {
    const routingMap = {
      version: 4 as const,
      pages: [
        { id: "a", slug: "a", path: "a.mdx", url: "/wiki/a", title: "A", type: "flow" as const, parent: null, provenance: null, references: ["src/a.ts"], symbols: [], files: [], lines: [], capabilities: [] },
        { id: "b", slug: "b", path: "b.mdx", url: "/wiki/b", title: "B", type: "flow" as const, parent: null, provenance: null, references: ["src/a.ts"], symbols: [], files: [], lines: [], capabilities: [] },
      ],
      byFile: {}, bySymbol: {},
    };
    expect(relatedHostedPages("a", routingMap)).toEqual([
      { id: "b", slug: "b", title: "B", score: 1 },
    ]);
  });
});
