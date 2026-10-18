import { describe, expect, it } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/page/routing-map";
import type { ImportEdge } from "@/lib/wiki/code-graph/imports";
import { buildAreaRefreshPlan } from "./refresh-areas";

function area(
  id: string,
  slug: string,
  title: string,
  files: string[],
): PageInput {
  return {
    id,
    slug,
    title,
    type: "overview",
    role: "area",
    parent: null,
    provenance: "outline",
    referencePaths: files,
  };
}

function graph(
  pages: PageInput[],
  universe: string[],
  edges: ImportEdge[],
) {
  const map = buildRoutingMap(pages);
  return {
    map,
    edges,
    report: {
      totals: {
        files: universe.length,
        documented: 0,
        mapped: pages.reduce(
          (sum, page) => sum + page.referencePaths.length,
          0,
        ),
        unmapped:
          universe.length -
          pages.reduce((sum, page) => sum + page.referencePaths.length, 0),
      },
      areas: [],
      files: universe.map((path) => {
        const owner = map.pages.find((page) =>
          page.references.includes(path),
        );
        return {
          path,
          tier: owner ? ("mapped" as const) : ("unmapped" as const),
          documentedBy: [],
          area: owner
            ? {
                id: owner.id,
                slug: owner.slug,
                title: owner.title,
                url: owner.url,
              }
            : null,
        };
      }),
      gaps: [],
    },
  };
}

describe("buildAreaRefreshPlan", () => {
  it("assigns each unmapped file to the Area with the strongest import weight", () => {
    const input = graph(
      [
        area("AREA_A", "alpha", "Alpha", ["src/a.ts"]),
        area("AREA_B", "beta", "Beta", ["src/b.ts"]),
      ],
      ["src/a.ts", "src/b.ts", "src/new.ts"],
      [
        { from: "src/new.ts", to: "src/a.ts", weight: 2 },
        { from: "src/new.ts", to: "src/b.ts", weight: 5 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "assign");

    expect(plan.assignments).toEqual([
      {
        path: "src/new.ts",
        areaId: "AREA_B",
        areaTitle: "Beta",
        weight: 5,
      },
    ]);
    expect(plan.newAreas).toEqual([]);
    expect(plan.beforeUnmapped).toBe(1);
    expect(plan.afterUnmapped).toBe(0);
  });

  it("groups a connected unmapped component into a proposed new Area", () => {
    const input = graph(
      [area("AREA_A", "alpha", "Alpha", ["src/a.ts"])],
      ["src/a.ts", "src/new/x.ts", "src/new/y.ts", "src/new/z.ts"],
      [
        { from: "src/new/x.ts", to: "src/new/y.ts", weight: 3 },
        { from: "src/new/y.ts", to: "src/new/z.ts", weight: 1 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "assign");

    expect(plan.assignments).toEqual([]);
    expect(plan.newAreas).toEqual([
      {
        key: "new-0",
        files: ["src/new/x.ts", "src/new/y.ts", "src/new/z.ts"],
      },
    ]);
    expect(plan.afterUnmapped).toBe(0);
  });

  it("leaves a component below the Area size floor Unmapped instead of minting a tiny Area", () => {
    const input = graph(
      [area("AREA_A", "alpha", "Alpha", ["src/a.ts"])],
      ["src/a.ts", "src/lonely.tsx", "src/pair/x.ts", "src/pair/y.ts"],
      // lonely.tsx has no imports at all; the pair coheres only with itself.
      [{ from: "src/pair/x.ts", to: "src/pair/y.ts", weight: 2 }],
    );

    const plan = buildAreaRefreshPlan(input, "assign");

    expect(plan.assignments).toEqual([]);
    expect(plan.newAreas).toEqual([]);
    expect(plan.beforeUnmapped).toBe(3);
    expect(plan.afterUnmapped).toBe(3);
  });

  it("honours a caller-supplied minClusterSize floor in assign mode", () => {
    const input = graph(
      [area("AREA_A", "alpha", "Alpha", ["src/a.ts"])],
      ["src/a.ts", "src/pair/x.ts", "src/pair/y.ts"],
      [{ from: "src/pair/x.ts", to: "src/pair/y.ts", weight: 2 }],
    );

    const plan = buildAreaRefreshPlan(input, "assign", { minClusterSize: 2 });

    expect(plan.newAreas).toEqual([
      { key: "new-0", files: ["src/pair/x.ts", "src/pair/y.ts"] },
    ]);
    expect(plan.afterUnmapped).toBe(0);
  });

  it("propagates an Area through connected new files before minting a new Area", () => {
    const input = graph(
      [area("AREA_A", "alpha", "Alpha", ["src/a.ts"])],
      ["src/a.ts", "src/new/near.ts", "src/new/far.ts"],
      [
        { from: "src/a.ts", to: "src/new/near.ts", weight: 4 },
        { from: "src/new/near.ts", to: "src/new/far.ts", weight: 3 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "assign");

    expect(plan.assignments.map((assignment) => assignment.path)).toEqual([
      "src/new/near.ts",
      "src/new/far.ts",
    ]);
    expect(plan.assignments.every((assignment) => assignment.areaId === "AREA_A")).toBe(
      true,
    );
    expect(plan.newAreas).toEqual([]);
  });

  it("preserves synchronous-round tie-breaking across competing Areas", () => {
    const input = graph(
      [
        area("AREA_Z", "zulu", "Zulu", ["root/z.ts"]),
        area("AREA_A", "alpha", "Alpha", ["root/a.ts"]),
      ],
      ["root/a.ts", "root/z.ts", "new/left.ts", "new/right.ts", "new/far.ts"],
      [
        { from: "root/z.ts", to: "new/left.ts", weight: 2 },
        { from: "root/a.ts", to: "new/right.ts", weight: 2 },
        { from: "new/left.ts", to: "new/far.ts", weight: 3 },
        { from: "new/right.ts", to: "new/far.ts", weight: 3 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "assign");

    expect(plan.assignments).toEqual([
      { path: "new/left.ts", areaId: "AREA_Z", areaTitle: "Zulu", weight: 2 },
      { path: "new/right.ts", areaId: "AREA_A", areaTitle: "Alpha", weight: 2 },
      { path: "new/far.ts", areaId: "AREA_A", areaTitle: "Alpha", weight: 3 },
    ]);
  });

  it("visits a large propagation chain a near-linear number of times", () => {
    const length = 2_000;
    const chain = Array.from({ length }, (_, index) => `new/${String(index).padStart(4, "0")}.ts`);
    const edges: ImportEdge[] = [
      { from: "root/a.ts", to: chain[0], weight: 1 },
      ...chain.slice(1).map((path, index) => ({
        from: chain[index],
        to: path,
        weight: 1,
      })),
    ];
    let neighbourVisits = 0;
    let frontierItems = 0;

    const plan = buildAreaRefreshPlan(
      graph(
        [area("AREA_A", "alpha", "Alpha", ["root/a.ts"])],
        ["root/a.ts", ...chain],
        edges,
      ),
      "assign",
      {},
      {
        onNeighbourVisit: () => { neighbourVisits += 1; },
        onFrontierItem: () => { frontierItems += 1; },
      },
    );

    expect(plan.assignments).toHaveLength(length);
    expect(plan.assignments.at(-1)?.path).toBe(chain.at(-1));
    expect(frontierItems).toBe(length);
    // Initialization sees both directions of each chain edge and propagation
    // sees each newly owned row once: a small constant multiple of V + E.
    expect(neighbourVisits).toBeLessThanOrEqual(edges.length * 4);
  });

  it("re-clusters the whole universe and preserves the best-overlap Area ids", () => {
    const input = graph(
      [
        area("AREA_A", "alpha", "Alpha", [
          "src/a1.ts",
          "src/a2.ts",
          "src/moved.ts",
        ]),
        area("AREA_B", "beta", "Beta", ["src/b1.ts", "src/b2.ts"]),
      ],
      [
        "src/a1.ts",
        "src/a2.ts",
        "src/b1.ts",
        "src/b2.ts",
        "src/moved.ts",
        "src/new.ts",
      ],
      [
        { from: "src/a1.ts", to: "src/a2.ts", weight: 5 },
        { from: "src/b1.ts", to: "src/b2.ts", weight: 50 },
        { from: "src/moved.ts", to: "src/b1.ts", weight: 8 },
        { from: "src/new.ts", to: "src/b2.ts", weight: 8 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "recluster", {
      minClusterSize: 1,
      minCohesion: 0,
    });

    expect(plan.reclusteredAreas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          areaId: "AREA_A",
          title: "Alpha",
          files: ["src/a1.ts", "src/a2.ts"],
        }),
        expect.objectContaining({
          areaId: "AREA_B",
          title: "Beta",
          files: ["src/b1.ts", "src/b2.ts", "src/moved.ts", "src/new.ts"],
        }),
      ]),
    );
    expect(plan.newAreas).toEqual([]);
    expect(plan.dissolvedAreas).toEqual([]);
  });

  it("marks an unmatched old Area for dissolution and identifies its successor", () => {
    const input = graph(
      [
        area("AREA_KEEP", "keep", "Keep", ["src/a.ts", "src/b.ts"]),
        area("AREA_OLD", "old", "Old", ["src/c.ts"]),
      ],
      ["src/a.ts", "src/b.ts", "src/c.ts"],
      [
        { from: "src/a.ts", to: "src/b.ts", weight: 5 },
        { from: "src/b.ts", to: "src/c.ts", weight: 5 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "recluster", {
      minClusterSize: 1,
      minCohesion: 0,
    });

    expect(plan.dissolvedAreas).toEqual([
      {
        areaId: "AREA_OLD",
        title: "Old",
        successor: { kind: "existing", areaId: "AREA_KEEP" },
      },
    ]);
  });

  it("surfaces a content Page whose cited files move without auto-reparenting it", () => {
    const input = graph(
      [
        area("AREA_A", "alpha", "Alpha", [
          "src/a1.ts",
          "src/a2.ts",
          "src/moved.ts",
        ]),
        area("AREA_B", "beta", "Beta", ["src/b1.ts", "src/b2.ts"]),
        {
          id: "PAGE_FLOW",
          slug: "moving-flow",
          title: "Moving flow",
          type: "flow",
          role: "content",
          parent: "AREA_A",
          provenance: "outline",
          referencePaths: ["src/moved.ts"],
        },
      ],
      ["src/a1.ts", "src/a2.ts", "src/b1.ts", "src/b2.ts", "src/moved.ts"],
      [
        { from: "src/a1.ts", to: "src/a2.ts", weight: 5 },
        { from: "src/b1.ts", to: "src/b2.ts", weight: 50 },
        { from: "src/moved.ts", to: "src/b1.ts", weight: 8 },
      ],
    );

    const plan = buildAreaRefreshPlan(input, "recluster", {
      minClusterSize: 1,
      minCohesion: 0,
    });

    expect(plan.possiblyMisparentedPages).toEqual([
      {
        pageId: "PAGE_FLOW",
        title: "Moving flow",
        slug: "moving-flow",
        currentAreaId: "AREA_A",
        currentAreaTitle: "Alpha",
        filesLeaving: ["src/moved.ts"],
        suggestedArea: { kind: "existing", areaId: "AREA_B" },
      },
    ]);
  });
});
