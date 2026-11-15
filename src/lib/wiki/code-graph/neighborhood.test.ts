import { describe, expect, it } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import type { ImportEdge } from "@/lib/code/graph/imports";
import {
  codeGraphSummary,
  explainNonNode,
  fileImports,
  normalizeGraphPath,
} from "./neighborhood";

const page = (
  id: string,
  slug: string,
  title: string,
  referencePaths: string[],
): PageInput => ({
  id,
  slug,
  title,
  type: "module",
  parent: null,
  provenance: null,
  referencePaths,
});

const edge = (from: string, to: string, weight = 1): ImportEdge => ({
  from,
  to,
  weight,
});

// a ─2→ b ⇄ d, c → b, and a barrel that only re-exports a.
const snapshot = {
  nodes: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/index.ts"],
  edges: [
    edge("src/a.ts", "src/b.ts", 2),
    edge("src/c.ts", "src/b.ts"),
    edge("src/b.ts", "src/d.ts"),
    edge("src/d.ts", "src/b.ts"),
    edge("src/index.ts", "src/a.ts"),
  ],
};

const map = buildRoutingMap([
  page("P_B", "b-internals", "B internals", ["src/b.ts", "src/d.ts"]),
  page("P_A", "a-entry", "A entry", ["src/a.ts"]),
]);

describe("normalizeGraphPath", () => {
  it("meets Windows separators and a leading ./ halfway", () => {
    expect(normalizeGraphPath(" .\\src\\b.ts ")).toBe("src/b.ts");
    expect(normalizeGraphPath("./././src/b.ts")).toBe("src/b.ts");
  });
});

describe("fileImports", () => {
  it("lists importers and imports by weight, each joined to its citing pages", () => {
    const result = fileImports(snapshot, map, "src/b.ts");
    expect(result).not.toBeNull();
    expect(result!.inDegree).toBe(3);
    expect(result!.outDegree).toBe(1);
    expect(result!.importers.map((n) => [n.path, n.weight])).toEqual([
      ["src/a.ts", 2],
      ["src/c.ts", 1],
      ["src/d.ts", 1],
    ]);
    expect(result!.importers[0].pages.map((p) => p.slug)).toEqual(["a-entry"]);
    expect(result!.importers[1].pages).toEqual([]);
    expect(result!.imports).toEqual([
      {
        path: "src/d.ts",
        weight: 1,
        pages: [{ id: "P_B", slug: "b-internals", title: "B internals" }],
        pageCount: 1,
      },
    ]);
    expect(result!.pages.map((p) => p.slug)).toEqual(["b-internals"]);
  });

  it("caps the pages carried per neighbor but keeps the subject's full list", () => {
    const hubMap = buildRoutingMap(
      Array.from({ length: 7 }, (_, i) =>
        page(`P${i}`, `page-${i}`, `Page ${i}`, ["src/a.ts", "src/b.ts"]),
      ),
    );
    const result = fileImports(snapshot, hubMap, "src/b.ts")!;
    const a = result.importers.find((n) => n.path === "src/a.ts")!;
    expect(a.pages).toHaveLength(5);
    expect(a.pageCount).toBe(7);
    expect(result.pages).toHaveLength(7);
  });

  it("returns only the cycles the file is a member of", () => {
    expect(fileImports(snapshot, map, "src/b.ts")!.cycles).toEqual([
      ["src/b.ts", "src/d.ts"],
    ]);
    expect(fileImports(snapshot, map, "src/a.ts")!.cycles).toEqual([]);
  });

  it("truncates each direction independently and says so", () => {
    const result = fileImports(snapshot, map, "src/b.ts", { limit: 2 });
    expect(result!.importers).toHaveLength(2);
    expect(result!.importersTruncated).toBe(true);
    expect(result!.inDegree).toBe(3);
    expect(result!.importsTruncated).toBe(false);
  });

  it("accepts a caller's spelling of a node path", () => {
    expect(fileImports(snapshot, map, ".\\src\\b.ts")!.path).toBe("src/b.ts");
  });

  it("is null for a path that is not a node", () => {
    expect(fileImports(snapshot, map, "src/nope.ts")).toBeNull();
    expect(fileImports(snapshot, map, "src/b.test.ts")).toBeNull();
  });
});

describe("explainNonNode", () => {
  it("separates a policy exclusion from an unknown file", () => {
    expect(explainNonNode("src/b.test.ts")).toContain("excluded");
    expect(explainNonNode("src/nope.ts")).toContain("not a tracked source file");
  });
});

describe("codeGraphSummary", () => {
  it("counts the graph and ranks load-bearing files with barrels excluded", () => {
    const summary = codeGraphSummary(snapshot);
    expect(summary.fileCount).toBe(5);
    expect(summary.edgeCount).toBe(5);
    expect(summary.loadBearing[0]).toEqual({
      file: "src/b.ts",
      inDegree: 3,
      outDegree: 1,
      degree: 4,
    });
    expect(summary.loadBearing.map((n) => n.file)).not.toContain("src/index.ts");
    expect(summary.cycles).toEqual([["src/b.ts", "src/d.ts"]]);
    expect(summary.cyclesTruncated).toBe(false);
  });

  it("observes truncation instead of guessing it", () => {
    const twoCycles = {
      nodes: ["a", "b", "c", "d"],
      edges: [edge("a", "b"), edge("b", "a"), edge("c", "d"), edge("d", "c")],
    };
    const summary = codeGraphSummary(twoCycles, { limit: 1 });
    expect(summary.cycles).toHaveLength(1);
    expect(summary.cyclesTruncated).toBe(true);
    expect(summary.loadBearing).toHaveLength(1);
  });

  it("lists only the bridges the load-bearing ranking does not already name", () => {
    // Two triangles joined through a low-degree seam. With limit 2 the
    // load-bearing list is the two degree-3 attachment points, which are also
    // the top bridges; the seam is what degree misses.
    const barbell = {
      nodes: ["l1", "l2", "l3", "r1", "r2", "r3", "seam"],
      edges: [
        edge("l1", "l2"), edge("l2", "l3"), edge("l1", "l3"),
        edge("r1", "r2"), edge("r2", "r3"), edge("r1", "r3"),
        edge("l1", "seam"), edge("r1", "seam"),
      ],
    };
    const summary = codeGraphSummary(barbell, { limit: 2 });
    expect(summary.loadBearing.map((n) => n.file)).toEqual(["l1", "r1"]);
    expect(summary.bridges).toEqual([
      { file: "seam", betweenness: expect.any(Number), degree: 2 },
    ]);
    expect(summary.bridgesApproximate).toBe(false);
  });
});
