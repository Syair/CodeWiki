/**
 * The pure, deterministic core of the Category tier (ADR-0032).
 *
 * A **Category** is a reference-less grouping Page that sits above the Louvain
 * **Area**s as the bounded top of the navigation forest. This module owns the
 * decisions that must be auditable and agent-free: *whether* to categorize at
 * all (the size gate) and *whether a forest is well-formed* (the invariants the
 * validation gate enforces). The semantic grouping itself — which Areas belong
 * together — is agent-drawn and lives in the rollup pass, exactly as the Louvain
 * partition is mechanical while its Area *names* are agent-drawn (ADR-0022).
 */

import type { Role } from "@/lib/wiki/schema";

/**
 * Below this many Areas a wiki reads fine as a flat root list, so no categories
 * are minted and Areas stay roots (ADR-0032). Categorization only engages once
 * roots would otherwise sprawl past a comfortable "start here" count.
 */
export const DEFAULT_TARGET_ROOT_COUNT = 7;

/**
 * A Category should hold a legible number of Areas. Above `max`, Consolidation
 * proposes a split; at/below `min`, a merge or dissolve. Soft targets — the
 * point is the self-balancing behavior, not the exact integers (ADR-0032).
 */
export const DEFAULT_CATEGORY_BAND = { min: 2, max: 9 } as const;

/** The Area facts the rollup agent groups over — titles/purposes only, never
 *  source, so categorization cannot smuggle a file into the coverage denominator. */
export type AreaSummary = { id: string; title: string; purpose: string };

/**
 * The size gate: categorize only when the Area count exceeds the target root
 * count. Keeps the feature invisible on small codebases and, with the
 * no-nesting rule, keeps a 3-Area repo out of the single-root spine ADR-0013
 * rejected.
 */
export function shouldCategorize(
  areaCount: number,
  targetRootCount: number = DEFAULT_TARGET_ROOT_COUNT,
): boolean {
  return areaCount > targetRootCount;
}

/** A forest node as the invariant checker sees it — identity, role, forest
 *  position, and how many code references it carries (not which). */
export type ForestNode = {
  id: string;
  /** Human-facing key for the violation message; the slug or title is fine. */
  label: string;
  role: Role;
  parent: string | null;
  referenceCount: number;
};

export type ForestViolation = {
  id: string;
  label: string;
  /** kebab-case rule slug, stable for tests and UI grouping. */
  rule:
    | "category-has-references"
    | "category-nested"
    | "category-empty"
    | "area-unfiled-while-categorized"
    | "area-parent-not-category";
  detail: string;
};

/**
 * Enforce the always-true structural invariants of the Category tier (ADR-0032).
 * Pure: a routing map / page set in, the list of violations out (empty ⇒ valid).
 * This is what the generated-page validation gate calls on any structural write.
 *
 * The rules:
 *  - a **Category carries no references** — it makes no coverage claim;
 *  - a **Category never nests** — single tier, so its `parent` is null;
 *  - a **Category is never empty** — an unused shelf should be dissolved;
 *  - once categories exist, **every Area is filed** under one (no un-shelved
 *    Area lingers at root while a category tier is present);
 *  - an **Area's only valid parent is a Category** (never another Area or a leaf).
 *
 * Note the invariants are conditional on categorization being *active*: an Area
 * at root is perfectly valid in a small, uncategorized wiki (the size gate), so
 * "unfiled Area" only fires when at least one Category exists.
 */
export function validateForest(nodes: readonly ForestNode[]): ForestViolation[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childCount = new Map<string, number>();
  for (const n of nodes) {
    if (n.parent) childCount.set(n.parent, (childCount.get(n.parent) ?? 0) + 1);
  }
  const anyCategory = nodes.some((n) => n.role === "category");

  const out: ForestViolation[] = [];
  for (const n of nodes) {
    if (n.role === "category") {
      if (n.referenceCount > 0) {
        out.push({
          id: n.id,
          label: n.label,
          rule: "category-has-references",
          detail: `Category "${n.label}" carries ${n.referenceCount} reference(s); a Category must be reference-less so Coverage never sees it.`,
        });
      }
      if (n.parent !== null) {
        out.push({
          id: n.id,
          label: n.label,
          rule: "category-nested",
          detail: `Category "${n.label}" has a parent; Categories do not nest (single tier).`,
        });
      }
      if ((childCount.get(n.id) ?? 0) === 0) {
        out.push({
          id: n.id,
          label: n.label,
          rule: "category-empty",
          detail: `Category "${n.label}" groups no Areas; an empty shelf should be dissolved.`,
        });
      }
    }

    if (n.role === "area") {
      if (n.parent === null) {
        if (anyCategory) {
          out.push({
            id: n.id,
            label: n.label,
            rule: "area-unfiled-while-categorized",
            detail: `Area "${n.label}" sits at root while a Category tier exists; every Area must be filed under a Category.`,
          });
        }
      } else {
        const parent = byId.get(n.parent);
        if (!parent || parent.role !== "category") {
          out.push({
            id: n.id,
            label: n.label,
            rule: "area-parent-not-category",
            detail: `Area "${n.label}" is parented under a non-Category; an Area's only valid parent is a Category.`,
          });
        }
      }
    }
  }
  return out;
}
