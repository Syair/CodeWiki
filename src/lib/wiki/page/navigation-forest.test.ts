import { describe, expect, it } from "vitest";
import {
  ancestorIds,
  forestIndex,
  forestNavigator,
  isAncestorId,
  isOnParentCycle,
  parentIndex,
  rootId,
  validateForest,
  wouldCloseParentCycle,
  type ForestNode,
} from "./navigation-forest";

/**
 * COD-199 — the five shapes every forest walk must survive. They are not
 * exotic: an agent write, a hand-edited frontmatter `parent:`, or a
 * half-applied Consolidation produces each of them, and before this Module one
 * caller hung on the second.
 */
const NORMAL = [
  { id: "root", parent: null },
  { id: "mid", parent: "root" },
  { id: "leaf", parent: "mid" },
];
const MISSING_PARENT = [{ id: "orphan", parent: "ghost" }];
const SELF_CYCLE = [{ id: "loop", parent: "loop" }];
const MULTI_CYCLE = [
  { id: "a", parent: "b" },
  { id: "b", parent: "c" },
  { id: "c", parent: "a" },
];
const BELOW_CYCLE = [...MULTI_CYCLE, { id: "below", parent: "a" }];

describe("ancestorIds", () => {
  it("walks an ordinary deep chain nearest-first", () => {
    expect(ancestorIds(parentIndex(NORMAL), "leaf")).toEqual(["mid", "root"]);
  });

  it("ends the chain at a parent nobody answers to", () => {
    expect(ancestorIds(parentIndex(MISSING_PARENT), "orphan")).toEqual([]);
  });

  it("yields nothing for a self-parent", () => {
    expect(ancestorIds(parentIndex(SELF_CYCLE), "loop")).toEqual([]);
  });

  it("stops a multi-node cycle at the id that closes it", () => {
    expect(ancestorIds(parentIndex(MULTI_CYCLE), "a")).toEqual(["b", "c"]);
  });

  it("terminates for a node hanging below a cycle", () => {
    expect(ancestorIds(parentIndex(BELOW_CYCLE), "below")).toEqual(["a", "b", "c"]);
  });

  it("is independent of the order nodes arrive in", () => {
    const forward = ancestorIds(parentIndex(NORMAL), "leaf");
    const reversed = ancestorIds(parentIndex([...NORMAL].reverse()), "leaf");
    expect(reversed).toEqual(forward);
  });
});

describe("isAncestorId / wouldCloseParentCycle", () => {
  const parents = parentIndex(NORMAL);

  it("is inclusive: a node is its own ancestor", () => {
    expect(isAncestorId(parents, "leaf", "leaf")).toBe(true);
  });

  it("finds a deeper ancestor and rejects a descendant", () => {
    expect(isAncestorId(parents, "root", "leaf")).toBe(true);
    expect(isAncestorId(parents, "leaf", "root")).toBe(false);
  });

  // The predicate the Consolidation detector pre-screens with and the apply op
  // enforces: they must never disagree about a proposed move.
  it("refuses self-parenting and re-parenting under a descendant", () => {
    expect(wouldCloseParentCycle(parents, "mid", "mid")).toBe(true);
    expect(wouldCloseParentCycle(parents, "mid", "leaf")).toBe(true);
    expect(wouldCloseParentCycle(parents, "leaf", "root")).toBe(false);
  });

  it("terminates against an already-corrupt forest", () => {
    expect(wouldCloseParentCycle(parentIndex(MULTI_CYCLE), "a", "b")).toBe(true);
    expect(wouldCloseParentCycle(parentIndex(SELF_CYCLE), "loop", "loop")).toBe(true);
  });
});

describe("rootId", () => {
  it("returns the top of an ordinary chain", () => {
    expect(rootId(parentIndex(NORMAL), "leaf")).toBe("root");
    expect(rootId(parentIndex(NORMAL), "root")).toBe("root");
  });

  it("returns the node itself when its parent names nobody", () => {
    expect(rootId(parentIndex(MISSING_PARENT), "orphan")).toBe("orphan");
  });

  it("is deterministic on malformed data", () => {
    expect(rootId(parentIndex(SELF_CYCLE), "loop")).toBe("loop");
    expect(rootId(parentIndex(MULTI_CYCLE), "a")).toBe("c");
    expect(rootId(parentIndex([...MULTI_CYCLE].reverse()), "a")).toBe("c");
  });
});

describe("isOnParentCycle", () => {
  it("names only the nodes that close a loop", () => {
    const parents = parentIndex(BELOW_CYCLE);
    expect(["a", "b", "c"].map((id) => isOnParentCycle(parents, id))).toEqual([
      true,
      true,
      true,
    ]);
    // A descendant of a cycle is hidden by it, but it is not the corruption.
    expect(isOnParentCycle(parents, "below")).toBe(false);
  });

  it("treats a self-parent as the length-1 case", () => {
    expect(isOnParentCycle(parentIndex(SELF_CYCLE), "loop")).toBe(true);
  });

  it("is false for well-formed and dangling chains alike", () => {
    expect(isOnParentCycle(parentIndex(NORMAL), "leaf")).toBe(false);
    expect(isOnParentCycle(parentIndex(MISSING_PARENT), "orphan")).toBe(false);
  });
});

describe("forestIndex", () => {
  it("derives roots and children from parent pointers", () => {
    const { roots, childrenByParent } = forestIndex(NORMAL);
    expect(roots.map((n) => n.id)).toEqual(["root"]);
    expect(childrenByParent.get("root")?.map((n) => n.id)).toEqual(["mid"]);
    expect(childrenByParent.get("mid")?.map((n) => n.id)).toEqual(["leaf"]);
  });

  it("reads a dangling parent as a root", () => {
    expect(forestIndex(MISSING_PARENT).roots.map((n) => n.id)).toEqual(["orphan"]);
  });

  // ADR-0013 derives roots as "the pages with no parent", so a cycle hides its
  // members. `validateForest` reports that; promoting them to roots here would
  // paper over the corruption with a plausible-looking tree.
  it("does not promote cycle members to roots", () => {
    expect(forestIndex(SELF_CYCLE).roots).toEqual([]);
    expect(forestIndex(MULTI_CYCLE).roots).toEqual([]);
  });

  it("treats an id-less node as a root (pre-migration Pages)", () => {
    expect(forestIndex([{ parent: null }, { id: "x", parent: null }]).roots).toHaveLength(2);
  });
});

describe("forestNavigator", () => {
  const pages = [
    { id: "shelf", parent: null, role: "category" },
    { id: "area", parent: "shelf", role: "area" },
    { id: "page", parent: "area", role: "content" },
    { id: "loose", parent: null, role: "content" },
  ];
  const isShelf = (node: (typeof pages)[number]) => node.role === "category";

  it("resolves ancestors as nodes, nearest first", () => {
    expect(
      forestNavigator(pages)
        .ancestors("page")
        .map((n) => n.id),
    ).toEqual(["area", "shelf"]);
  });

  it("resolves the Category shelf a Page sits on, and null when unshelved", () => {
    const forest = forestNavigator(pages);
    expect(forest.shelf("page", isShelf)?.id).toBe("shelf");
    expect(forest.shelf("shelf", isShelf)?.id).toBe("shelf");
    expect(forest.shelf("loose", isShelf)).toBeNull();
  });

  it("returns no shelf for a Page trapped on a cycle", () => {
    const forest = forestNavigator([...pages, ...MULTI_CYCLE.map((n) => ({ ...n, role: "content" }))]);
    expect(forest.shelf("a", isShelf)).toBeNull();
  });
});

const node = (
  id: string,
  role: ForestNode["role"],
  parent: string | null,
  referenceCount = 0,
): ForestNode => ({ id, label: id, role, parent, referenceCount });

describe("validateForest (ADR-0032 invariants)", () => {
  it("accepts a well-formed categorized forest", () => {
    const nodes = [
      node("CAT", "category", null),
      node("A1", "area", "CAT", 5),
      node("A2", "area", "CAT", 3),
      node("F1", "content", "A1", 2),
    ];
    expect(validateForest(nodes)).toEqual([]);
  });

  it("accepts uncategorized Areas at root (small wiki, no categories)", () => {
    const nodes = [node("A1", "area", null, 5), node("A2", "area", null, 3)];
    expect(validateForest(nodes)).toEqual([]);
  });

  it("flags a Category that carries references", () => {
    const nodes = [node("CAT", "category", null, 4), node("A1", "area", "CAT", 1)];
    const rules = validateForest(nodes).map((v) => v.rule);
    expect(rules).toContain("category-has-references");
  });

  it("flags a nested Category (single tier)", () => {
    const nodes = [
      node("TOP", "category", null),
      node("CAT", "category", "TOP"),
      node("A1", "area", "CAT", 1),
      node("A2", "area", "TOP", 1),
    ];
    expect(validateForest(nodes).map((v) => v.rule)).toContain("category-nested");
  });

  it("flags an empty Category", () => {
    const nodes = [
      node("CAT", "category", null),
      node("CAT2", "category", null),
      node("A1", "area", "CAT", 1),
    ];
    const empty = validateForest(nodes).filter((v) => v.rule === "category-empty");
    expect(empty.map((v) => v.id)).toEqual(["CAT2"]);
  });

  it("flags an unfiled Area only once a Category tier exists", () => {
    const filed = [node("CAT", "category", null), node("A1", "area", "CAT", 1)];
    const unfiled = [
      node("CAT", "category", null),
      node("A1", "area", "CAT", 1),
      node("A2", "area", null, 1),
    ];
    expect(validateForest(filed)).toEqual([]);
    expect(validateForest(unfiled).map((v) => v.rule)).toContain(
      "area-unfiled-while-categorized",
    );
  });

  it("flags an Area parented under a non-Category", () => {
    const nodes = [
      node("CAT", "category", null),
      node("A1", "area", "CAT", 1),
      node("A2", "area", "A1", 1), // parented under an Area, not a Category
    ];
    expect(validateForest(nodes).map((v) => v.rule)).toContain(
      "area-parent-not-category",
    );
  });

  it("flags a page that is its own parent", () => {
    // What a merge of a parent into its own child used to write to disk: the
    // survivor and its whole subtree drop out of the forest silently.
    const nodes = [
      node("ROOT", "content", null),
      node("SELF", "content", "SELF", 3),
      node("BELOW", "content", "SELF", 1),
    ];
    const cycles = validateForest(nodes).filter((v) => v.rule === "parent-cycle");
    expect(cycles.map((v) => v.id)).toEqual(["SELF"]);
    expect(cycles[0].detail).toContain("its own parent");
  });

  it("flags every page on a longer cycle, but not the pages hanging below it", () => {
    const nodes = [
      node("A", "content", "C"),
      node("B", "content", "A"),
      node("C", "content", "B"),
      node("LEAF", "content", "C"),
    ];
    const cycles = validateForest(nodes).filter((v) => v.rule === "parent-cycle");
    expect(cycles.map((v) => v.id).sort()).toEqual(["A", "B", "C"]);
  });

  it("does not flag an ordinary deep chain", () => {
    const nodes = [
      node("A", "content", null),
      node("B", "content", "A"),
      node("C", "content", "B"),
    ];
    expect(validateForest(nodes)).toEqual([]);
  });

  it("flags root content once a Category tier exists", () => {
    const nodes = [
      node("CAT", "category", null),
      node("A1", "area", "CAT", 1),
      node("CONTENT", "content", null, 2),
    ];
    expect(validateForest(nodes).map((v) => v.rule)).toContain(
      "content-unfiled-while-categorized",
    );
  });
});
