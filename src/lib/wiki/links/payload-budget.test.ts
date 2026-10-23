import { describe, expect, it } from "vitest";
import { packGraphPayload, unpackGraphPayload } from "./graph-payload";
import type { PageGraphData } from "./page-graph";
import {
  packSearchIndex,
  unpackSearchIndex,
  type SearchEntry,
} from "@/lib/wiki/search/search-payload";

const kib = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8") / 1024;

function graph(pages: number): PageGraphData {
  const nodes = Array.from({ length: pages }, (_, index) => ({
    id: `01AUDIT${String(index).padStart(18, "0")}`,
    slug: `page-${index}-workflow`,
    title: `Page ${index} workflow and operational boundary`,
    type: "flow" as const,
    parent: null,
    isOrphan: index === 0,
  }));
  const edges = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => ({
    source: nodes[index].id,
    target: nodes[index + 1].id,
  }));
  const files = nodes.flatMap((node, index) => [
    {
      path: `src/domain-${index}/workflow-handler.ts`,
      pageIds: [node.id],
    },
    {
      path: `src/shared/contract-${index % 50}.ts`,
      pageIds: [node.id, nodes[(index + 1) % pages].id],
    },
  ]);
  const overlapEdges = edges.map((edge, index) => ({
    ...edge,
    overlapScore: 0.75,
    sharedUnits: [`src/shared/contract-${index % 50}.ts#executeWorkflow`],
  }));
  return { nodes, edges, files, overlapEdges };
}

function searchEntries(pages: number): SearchEntry[] {
  return Array.from({ length: pages }, (_, index) => {
    const base = {
      id: `01AUDIT${String(index).padStart(18, "0")}`,
      slug: `page-${index}-workflow`,
    };
    const pageTitle = `Page ${index} workflow and operational boundary`;
    return [
      {
        kind: "page" as const,
        ...base,
        title: pageTitle,
        type: "flow" as const,
      },
      ...Array.from({ length: 3 }, (_, heading) => ({
        kind: "heading" as const,
        ...base,
        pageTitle,
        heading: `Phase ${heading} and its operational responsibilities`,
      })),
      ...Array.from({ length: 5 }, (_, reference) => ({
        kind: "reference" as const,
        ...base,
        pageTitle,
        label: `src/domain-${index}/handler-${reference}.ts # executeWorkflow`,
      })),
    ];
  }).flat();
}

describe("whole-wiki payload budgets (AUD-014)", () => {
  it("preserves every rendered graph relationship across the serialization seam", () => {
    const rich = graph(3);
    const unpacked = unpackGraphPayload(packGraphPayload(rich));

    expect(unpacked.edges).toEqual(rich.edges);
    expect(unpacked.files).toEqual(rich.files);
    expect(unpacked.overlapEdges).toEqual(
      rich.overlapEdges.map(({ source, target }) => ({ source, target })),
    );
  });

  it.each([
    [500, 160],
    [1_000, 320],
  ])("keeps the %i-Page Graph RSC payload under %i KiB", (pages, budget) => {
    const rich = graph(pages);
    const packed = packGraphPayload(rich);

    expect(kib(packed)).toBeLessThan(budget);
    expect(kib(packed)).toBeLessThan(kib(rich) * 0.6);
    expect(unpackGraphPayload(packed).nodes).toHaveLength(pages);
    expect(JSON.stringify(packed)).not.toContain("sharedUnits");
  });

  it.each([
    [500, 300],
    [1_000, 600],
  ])("keeps the %i-Page search payload under %i KiB", (pages, budget) => {
    const entries = searchEntries(pages);
    const packed = packSearchIndex(entries);

    expect(kib(packed)).toBeLessThan(budget);
    expect(kib(packed)).toBeLessThan(kib(entries) * 0.55);
    expect(unpackSearchIndex(packed)).toHaveLength(entries.length);
  });
});
