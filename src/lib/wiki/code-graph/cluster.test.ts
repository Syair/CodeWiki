import { describe, expect, it } from "vitest";
import { partitionFiles } from "./cluster";
import type { ImportEdge } from "./imports";

/** Two fully-connected triangles joined by a single weak bridge edge. */
function twoTriangles(): { nodes: string[]; edges: ImportEdge[] } {
  const nodes = ["a1", "a2", "a3", "b1", "b2", "b3"];
  const e = (from: string, to: string, weight: number): ImportEdge => ({ from, to, weight });
  const edges = [
    e("a1", "a2", 5), e("a2", "a3", 5), e("a1", "a3", 5),
    e("b1", "b2", 5), e("b2", "b3", 5), e("b1", "b3", 5),
    e("a1", "b1", 1), // weak bridge
  ];
  return { nodes, edges };
}

describe("partitionFiles", () => {
  it("separates two densely-connected groups into two Areas", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles(nodes, edges, { minClusterSize: 3, maxAreas: 12 });
    expect(areas).toHaveLength(2);
    for (const a of areas) expect(a.files).toHaveLength(3);
    // Each Area's files all share the same prefix (a* together, b* together).
    for (const a of areas) {
      const prefixes = new Set(a.files.map((f) => f[0]));
      expect(prefixes.size).toBe(1);
    }
  });

  it("folds an isolated/tiny community into a real Area", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles([...nodes, "orphan"], edges, { minClusterSize: 3 });
    expect(areas).toHaveLength(2); // orphan absorbed, not its own Area
    const all = areas.flatMap((a) => a.files);
    expect(all).toContain("orphan");
    expect(all).toHaveLength(7);
  });

  it("caps the number of Areas by merging the smallest down", () => {
    const { nodes, edges } = twoTriangles();
    // Add a third group so raw Louvain would find 3; cap to 2.
    const extra: ImportEdge[] = [
      { from: "c1", to: "c2", weight: 5 },
      { from: "c2", to: "c3", weight: 5 },
      { from: "c1", to: "c3", weight: 5 },
      { from: "b3", to: "c1", weight: 1 },
    ];
    const areas = partitionFiles(
      [...nodes, "c1", "c2", "c3"],
      [...edges, ...extra],
      { minClusterSize: 3, maxAreas: 2 },
    );
    expect(areas).toHaveLength(2);
    expect(areas.flatMap((a) => a.files)).toHaveLength(9);
  });

  it("ids are stable and sorted largest-first", () => {
    const { nodes, edges } = twoTriangles();
    const areas = partitionFiles([...nodes, "orphan"], edges, { minClusterSize: 3 });
    expect(areas.map((a) => a.id)).toEqual([0, 1]);
    expect(areas[0].files.length).toBeGreaterThanOrEqual(areas[1].files.length);
  });

  it("is deterministic across runs (seeded)", () => {
    const { nodes, edges } = twoTriangles();
    const a = partitionFiles(nodes, edges);
    const b = partitionFiles(nodes, edges);
    expect(a).toEqual(b);
  });

  it("handles an empty repo and an edgeless repo", () => {
    expect(partitionFiles([], [])).toEqual([]);
    const areas = partitionFiles(["x", "y"], [], { minClusterSize: 3 });
    // No edges → folded into a single Area by the tiny-merge fallback.
    expect(areas).toHaveLength(1);
    expect(areas[0].files).toEqual(["x", "y"]);
  });
});
