import { describe, it, expect } from "vitest";
import {
  shouldCategorize,
  validateForest,
  DEFAULT_TARGET_ROOT_COUNT,
  type ForestNode,
} from "./categories";

const node = (
  id: string,
  role: ForestNode["role"],
  parent: string | null,
  referenceCount = 0,
): ForestNode => ({ id, label: id, role, parent, referenceCount });

describe("shouldCategorize (size gate)", () => {
  it("stays flat at or below the target root count", () => {
    expect(shouldCategorize(DEFAULT_TARGET_ROOT_COUNT)).toBe(false);
    expect(shouldCategorize(3)).toBe(false);
  });
  it("engages once Areas would sprawl past the target", () => {
    expect(shouldCategorize(DEFAULT_TARGET_ROOT_COUNT + 1)).toBe(true);
    expect(shouldCategorize(25)).toBe(true);
  });
});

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
