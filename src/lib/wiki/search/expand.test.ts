import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import { findDuplicate, findDuplicates } from "./expand";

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

describe("findDuplicate", () => {
  it("recognizes normalized titles even when they have no searchable ASCII words", () => {
    const held = buildRoutingMap([page("ID_SAME", "checkout", "支付 确认")]);
    expect(findDuplicate(held, " 支付　 确认 ")).toMatchObject({ entry: { id: "ID_SAME" }, score: 1 });
  });

  it("matches a concept that an existing page already covers", () => {
    const hit = findDuplicate(map, "drift detection");
    expect(hit?.entry.id).toBe("ID_DRIFT");
    expect(hit!.score).toBeGreaterThanOrEqual(0.6);
  });

  it("matches despite punctuation/casing differences", () => {
    expect(findDuplicate(map, "Command palette search")?.entry.id).toBe("ID_SEARCH");
  });

  it("returns null for a deepening concept no page covers (→ generate)", () => {
    // 'tree-sitter symbol resolution' shares no meaningful tokens with any title
    expect(findDuplicate(map, "tree-sitter symbol resolution")).toBeNull();
  });

  it("returns null for an unrelated concept", () => {
    expect(findDuplicate(map, "kubernetes ingress autoscaling")).toBeNull();
  });

  it("respects a custom threshold", () => {
    // 'reference repair' overlaps the ref-location title on 1 of its 2 tokens
    // = 0.5: a gap at the default 0.6, but a hit under a looser 0.3.
    expect(findDuplicate(map, "reference repair")).toBeNull();
    expect(findDuplicate(map, "reference repair", 0.3)?.entry.id).toBe("ID_REF");
  });

  it("ranks the whole corpus before applying a candidate limit", () => {
    const lateBest = buildRoutingMap([
      page("ID_EARLY", "a-login", "Login basics"),
      page("ID_BEST", "z-login-flow", "Login flow"),
    ]);
    expect(findDuplicates(lateBest, "login flow guide", { threshold: 0.2, limit: 1 })[0]?.entry.id).toBe(
      "ID_BEST",
    );
    expect(findDuplicate(lateBest, "login flow guide")?.entry.id).toBe("ID_BEST");
  });
});
