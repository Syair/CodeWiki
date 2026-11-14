import { describe, expect, it } from "vitest";
import {
  packSearchIndex,
  unpackSearchIndex,
  type SearchEntry,
} from "@/lib/wiki/search/search-payload";

const kib = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8") / 1024;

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
