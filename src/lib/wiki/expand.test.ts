import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "./routing-map";
import { findCoverage, findRelated, tokenize } from "./expand";

const page = (id: string, slug: string, title: string): PageInput => ({
  id,
  slug,
  title,
  type: "flow",
  parent: null,
  provenance: "outline",
  referencePaths: [],
});

const map = buildRoutingMap([
  page("ID_DRIFT", "drift-module", "The drift detection module"),
  page("ID_SEARCH", "command-palette-search-flow", "Command-palette search flow"),
  page("ID_REF", "resolving-a-reference", "Resolving a reference to a source location"),
]);

describe("tokenize", () => {
  it("lowercases, splits, and drops stopwords + short noise", () => {
    expect([...tokenize("How the Drift-detection module works")].sort()).toEqual([
      "detection",
      "drift",
      "works",
    ]);
  });
});

describe("findCoverage", () => {
  it("matches a concept that an existing page already covers", () => {
    const hit = findCoverage(map, "drift detection");
    expect(hit?.entry.id).toBe("ID_DRIFT");
    expect(hit!.score).toBeGreaterThanOrEqual(0.6);
  });

  it("matches despite punctuation/casing differences", () => {
    expect(findCoverage(map, "Command palette search")?.entry.id).toBe("ID_SEARCH");
  });

  it("returns null for a deepening concept no page covers (→ generate)", () => {
    // 'tree-sitter symbol resolution' shares no meaningful tokens with any title
    expect(findCoverage(map, "tree-sitter symbol resolution")).toBeNull();
  });

  it("returns null for an unrelated concept", () => {
    expect(findCoverage(map, "kubernetes ingress autoscaling")).toBeNull();
  });

  it("respects a custom threshold", () => {
    // 'reference repair' overlaps the ref-location title on 1 of its 2 tokens
    // = 0.5: a gap at the default 0.6, but a hit under a looser 0.3.
    expect(findCoverage(map, "reference repair")).toBeNull();
    expect(findCoverage(map, "reference repair", 0.3)?.entry.id).toBe("ID_REF");
  });
});

describe("findRelated", () => {
  it("returns ranked related pages above the loose threshold", () => {
    const rel = findRelated(map, "drift detection search");
    expect(rel.map((r) => r.entry.id)).toEqual(["ID_DRIFT", "ID_SEARCH"]);
    expect(rel[0].score).toBeGreaterThan(rel[1].score);
  });

  it("honors the limit", () => {
    expect(
      findRelated(map, "drift detection search", { limit: 1 }).map((r) => r.entry.id),
    ).toEqual(["ID_DRIFT"]);
  });

  it("returns nothing for an unrelated query", () => {
    expect(findRelated(map, "kubernetes ingress autoscaling")).toEqual([]);
  });
});
