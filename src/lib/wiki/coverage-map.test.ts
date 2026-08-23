import { afterEach, describe, expect, it } from "vitest";
import { computeCoverage, type CoverageGraph } from "./coverage";
import {
  _coverageMapCommunityGroupCallsForTests,
  _coverageMapMembershipPassesForTests,
  _disableCoverageMapCommunityGroupCallsForTests,
  buildCoverageMapOverview,
  buildCoverageMapView,
  DIRECT_FILE_LIMIT,
} from "./coverage-map";
import type { ImportEdge } from "./code-graph/imports";
import type { RoutingMap } from "./routing-map";

type MapPage = RoutingMap["pages"][number];

afterEach(() => _disableCoverageMapCommunityGroupCallsForTests());

function page(input: {
  id: string;
  title: string;
  role: "category" | "area" | "content";
  parent?: string | null;
  references?: string[];
}): MapPage {
  const references = input.references ?? [];
  return {
    id: input.id,
    slug: input.id,
    path: `${input.id}.mdx`,
    url: `/wiki/${input.id}`,
    title: input.title,
    type: input.role === "area" ? "overview" : "module",
    role: input.role,
    purpose: `${input.title} purpose`,
    parent: input.parent ?? null,
    provenance: null,
    references,
    symbols: [],
    files: references,
    lines: [],
    capabilities: [],
  };
}

function graph(input: {
  universe: string[];
  edges?: ImportEdge[];
  pages: MapPage[];
}): CoverageGraph {
  const byFile: Record<string, string[]> = {};
  for (const p of input.pages) {
    for (const path of p.references) (byFile[path] ??= []).push(p.id);
  }
  const map: RoutingMap = {
    version: 5,
    pages: input.pages,
    byFile,
    bySymbol: {},
  };
  const edges = input.edges ?? [];
  return {
    report: computeCoverage({ universe: input.universe, edges, map }),
    edges,
    map,
  };
}

describe("Coverage Map progressive projections", () => {
  const fixture = graph({
    universe: ["a/one.ts", "a/two.ts", "b/one.ts", "b/two.ts", "c/one.ts", "new/file.ts"],
    edges: [
      { from: "a/one.ts", to: "b/one.ts", weight: 1 },
      { from: "a/two.ts", to: "c/one.ts", weight: 2 },
      { from: "new/file.ts", to: "a/two.ts", weight: 1 },
    ],
    pages: [
      page({ id: "cat", title: "Core systems", role: "category" }),
      page({
        id: "area-a",
        title: "Area A",
        role: "area",
        parent: "cat",
        references: ["a/one.ts", "a/two.ts"],
      }),
      page({
        id: "area-b",
        title: "Area B",
        role: "area",
        parent: "cat",
        references: ["b/one.ts", "b/two.ts"],
      }),
      page({ id: "area-c", title: "Area C", role: "area", references: ["c/one.ts"] }),
      page({ id: "detail-a", title: "A detail", role: "content", references: ["a/one.ts"] }),
    ],
  });

  it("starts with Categories, root Areas, and one Outside Areas aggregate", () => {
    const overview = buildCoverageMapOverview(fixture);
    expect(overview.level).toBe("repository");
    expect(overview.nodes.map((node) => node.id).sort()).toEqual([
      "area:area-c",
      "category:cat",
      "outside:all",
    ]);
    expect(overview.nodes.find((node) => node.id === "category:cat")).toMatchObject({
      fileCount: 4,
      counts: { documented: 1, mapped: 3, unmapped: 0 },
    });
    expect(overview.nodes.find((node) => node.id === "outside:all")).toMatchObject({
      fileCount: 1,
      counts: { documented: 0, mapped: 0, unmapped: 1 },
    });
    expect(overview.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "area:area-c", target: "category:cat", weight: 2 }),
        expect.objectContaining({ source: "category:cat", target: "outside:all", weight: 1 }),
      ]),
    );
  });

  it("drills Category to Areas, then a small Area directly to files", () => {
    const category = buildCoverageMapView(fixture, "category:cat");
    expect(category?.level).toBe("category");
    expect(category?.nodes.map((node) => node.id).sort()).toEqual(["area:area-a", "area:area-b"]);

    const area = buildCoverageMapView(fixture, "area:area-a");
    expect(area?.level).toBe("area");
    expect(area?.nodes).toHaveLength(2);
    expect(area?.nodes.every((node) => node.kind === "file")).toBe(true);
    expect(area?.nodes.find((node) => node.path === "a/one.ts")).toMatchObject({
      counts: { documented: 1, mapped: 0, unmapped: 0 },
      documentedBy: [{ title: "A detail", url: "/wiki/detail-a" }],
    });
  });

  it("inserts a bounded community level only when an Area is large", () => {
    const files = Array.from(
      { length: DIRECT_FILE_LIMIT + 8 },
      (_, index) => `src/feature-${index % 2}/part-${index % 4}/file-${index}.ts`,
    );
    const large = graph({
      universe: files,
      pages: [page({ id: "big", title: "Large Area", role: "area", references: files })],
    });
    _coverageMapCommunityGroupCallsForTests(true);
    const area = buildCoverageMapView(large, "area:big");
    const callsAfterArea = _coverageMapCommunityGroupCallsForTests();
    expect(area?.nodes.length).toBeGreaterThan(1);
    expect(area?.nodes.every((node) => node.kind === "community")).toBe(true);
    expect(area?.nodes.every((node) => node.fileCount <= DIRECT_FILE_LIMIT)).toBe(true);

    const community = area!.nodes[0];
    const detail = buildCoverageMapView(large, community.id);
    // The selected community is grouped once; drilling must not first rebuild
    // the whole Area projection just to locate the same child.
    expect(_coverageMapCommunityGroupCallsForTests() - callsAfterArea).toBe(1);
    expect(detail?.level).toBe("community");
    expect(detail?.nodes.every((node) => node.kind === "file")).toBe(true);
    expect(detail?.nodes.length).toBe(community.fileCount);
  });

  it("uses barrel-pruned Gap degrees for file-node sizing", () => {
    const snapshot = graph({
      universe: ["src/index.ts", "src/real.ts"],
      edges: [
        { from: "src/index.ts", to: "src/real.ts", weight: 1 },
      ],
      pages: [],
    });
    const view = buildCoverageMapView(snapshot, "outside:all");
    const nodesByPath = new Map(
      (view?.nodes ?? []).map((node) => [node.path, node]),
    );
    expect(nodesByPath.get("src/index.ts")?.degree).toBe(0);
    expect(nodesByPath.get("src/real.ts")?.degree).toBe(0);
    for (const gap of snapshot.report.gaps) {
      expect(nodesByPath.get(gap.path)?.degree).toBe(gap.degree);
    }
  });
});

describe("zoom requests", () => {
  const large = graph({
    universe: Array.from(
      { length: DIRECT_FILE_LIMIT + 8 },
      (_, index) => `src/feature-${index % 2}/part-${index % 4}/file-${index}.ts`,
    ),
    pages: [
      page({ id: "cat", title: "Core", role: "category" }),
      page({
        id: "big",
        title: "Large Area",
        role: "area",
        parent: "cat",
        references: Array.from(
          { length: DIRECT_FILE_LIMIT + 8 },
          (_, index) => `src/feature-${index % 2}/part-${index % 4}/file-${index}.ts`,
        ),
      }),
    ],
  });

  it("answers root, Category, Area, community, and refuses a leaf", () => {
    expect(buildCoverageMapOverview(large).level).toBe("repository");
    expect(buildCoverageMapView(large, "category:cat")?.level).toBe("category");

    const area = buildCoverageMapView(large, "area:big");
    expect(area?.level).toBe("area");

    const community = buildCoverageMapView(large, area!.nodes[0].id);
    expect(community?.level).toBe("community");
    expect(community?.nodes.every((node) => node.kind === "file")).toBe(true);

    // A file is a leaf: the client selects it, it does not open.
    const leaf = community!.nodes[0];
    expect(leaf.navigable).toBe(false);
    expect(buildCoverageMapView(large, leaf.id)).toBeNull();
  });

  it("refuses a malformed or unknown node instead of guessing a level", () => {
    for (const nodeId of [
      "",
      "nonsense",
      "category:missing",
      "area:missing",
      "community:",
      "community:area:missing:abcdef",
      "community:notaparent",
    ]) {
      expect(buildCoverageMapView(large, nodeId)).toBeNull();
    }
  });

  it("derives a community's Parent from its own id", () => {
    // No `parent` travels with the request, so a client cannot pair one Area's
    // community with another Area's file set (COD-176).
    const area = buildCoverageMapView(large, "area:big")!;
    const community = area.nodes[0];
    expect(community.id.startsWith("community:area:big:")).toBe(true);
    expect(buildCoverageMapView(large, community.id)?.focusId).toBe(community.id);
  });

  it("builds node-to-file membership once per request and reuses it per level", () => {
    // Membership used to be one `files.filter` per Area, so the cost of opening
    // any level grew with Areas × files. One pass now, once per request.
    const manyAreas = graph({
      universe: Array.from({ length: 40 }, (_, index) => `src/mod-${index}/file.ts`),
      pages: Array.from({ length: 20 }, (_, index) =>
        page({
          id: `area-${index}`,
          title: `Area ${index}`,
          role: "area",
          references: [`src/mod-${index}.ts`, `src/mod-${index}/file.ts`],
        }),
      ),
    });

    _coverageMapMembershipPassesForTests(true);
    buildCoverageMapOverview(manyAreas);
    expect(_coverageMapMembershipPassesForTests()).toBe(1);

    buildCoverageMapView(manyAreas, "area:area-3");
    buildCoverageMapView(manyAreas, "outside:all");
    // One pass per request, independent of how many Areas the repository has.
    expect(_coverageMapMembershipPassesForTests()).toBe(3);
  });

  it("groups a large Area's communities at most once per request", () => {
    _coverageMapCommunityGroupCallsForTests(true);
    const area = buildCoverageMapView(large, "area:big")!;
    const community = area.nodes[0];
    const afterArea = _coverageMapCommunityGroupCallsForTests();

    buildCoverageMapView(large, community.id);

    // A drill-down groups the parent once to locate its child, and never
    // rebuilds the whole Area projection to get there.
    expect(_coverageMapCommunityGroupCallsForTests() - afterArea).toBe(1);
  });
});
