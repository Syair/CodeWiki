/**
 * The pure, deterministic core of the Category tier (ADR-0032).
 *
 * A **Category** is a reference-less grouping Page that sits above every
 * otherwise-top-level Page as the bounded top of the navigation forest. This module owns the
 * decisions that must be auditable and agent-free: *whether* to categorize at
 * all (the size gate) and *whether a forest is well-formed* (the invariants the
 * validation gate enforces). The semantic grouping itself — which Pages belong
 * together — is agent-drawn and lives in the rollup pass, exactly as the Louvain
 * partition is mechanical while its Area *names* are agent-drawn (ADR-0022).
 */

import type { Role } from "@/lib/wiki/schema";

/**
 * Below this many top-level Pages a wiki reads fine as a flat root list, so no
 * categories are minted and those Pages stay roots. Categorization only engages once
 * roots would otherwise sprawl past a comfortable "start here" count.
 */
export const DEFAULT_TARGET_ROOT_COUNT = 7;

/**
 * A Category should hold a legible number of direct child Pages. Above `max`, Consolidation
 * proposes a split; at/below `min`, a merge or dissolve. Soft targets — the
 * point is the self-balancing behavior, not the exact integers (ADR-0032).
 */
export const DEFAULT_CATEGORY_BAND = { min: 2, max: 9 } as const;

/** The Page facts the rollup agent groups over — titles/purposes/roles only, never
 *  source, so categorization cannot change the coverage denominator. */
export type CategorizationPageSummary = {
  id: string;
  title: string;
  purpose: string;
  role: Exclude<Role, "category">;
};

/**
 * The size gate: categorize only when the top-level Page count exceeds the target root
 * count. Keeps the feature invisible on small codebases and, with the
 * no-nesting rule, keeps a 3-Page root list out of the single-root spine ADR-0013
 * rejected.
 */
export function shouldCategorize(
  pageCount: number,
  targetRootCount: number = DEFAULT_TARGET_ROOT_COUNT,
): boolean {
  return pageCount > targetRootCount;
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
    | "parent-cycle"
    | "category-has-references"
    | "category-nested"
    | "category-empty"
    | "area-unfiled-while-categorized"
    | "area-parent-not-category"
    | "content-unfiled-while-categorized";
  detail: string;
};

/**
 * True when `node` sits *on* a parent cycle — its own id reappears while
 * walking its ancestor chain. A self-parent is the length-1 case. A node merely
 * hanging *below* someone else's cycle is not reported: the seen-set stops the
 * walk and only the nodes that close a loop are named, so one corruption yields
 * one violation per looping node rather than one per descendant.
 */
function onParentCycle(node: ForestNode, byId: Map<string, ForestNode>): boolean {
  const seen = new Set<string>([node.id]);
  let cur = node.parent;
  while (cur) {
    if (cur === node.id) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = byId.get(cur)?.parent ?? null;
  }
  return false;
}

/**
 * Enforce the always-true structural invariants of the navigation forest and
 * its Category tier (ADR-0032). Pure: a routing map / page set in, the list of
 * violations out (empty ⇒ valid). `commitStructuralChange` runs this over the
 * freshly rebuilt routing map after every structural write and *reports* what it
 * finds (the write has already landed by then; refusal belongs at the op, as
 * applyMerge/applyReparent do for cycles).
 *
 * The rules:
 *  - **no Page is its own ancestor** — a cycle hides it and its whole subtree
 *    from the forest, which derives roots as "the pages with no parent";
 *  - a **Category carries no references** — it makes no coverage claim;
 *  - a **Category never nests** — single tier, so its `parent` is null;
 *  - a **Category is never empty** — an unused shelf should be dissolved;
 *  - once categories exist, **every top-level Page is filed** under one;
 *  - an **Area's only valid parent is a Category** (never another Area or a leaf).
 *
 * Note the Category invariants are conditional on categorization being *active*:
 * an Area at root is perfectly valid in a small, uncategorized wiki (the size
 * gate), so "unfiled Area" only fires when at least one Category exists. The
 * cycle rule is unconditional — it is never valid.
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
    if (onParentCycle(n, byId)) {
      out.push({
        id: n.id,
        label: n.label,
        rule: "parent-cycle",
        detail:
          n.parent === n.id
            ? `Page "${n.label}" is its own parent; it and its whole subtree are unreachable from any root.`
            : `Page "${n.label}" is its own ancestor (parent cycle); it and its whole subtree are unreachable from any root.`,
      });
    }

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
          detail: `Category "${n.label}" groups no Pages; an empty shelf should be dissolved.`,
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

    if (n.role === "content" && n.parent === null && anyCategory) {
      out.push({
        id: n.id,
        label: n.label,
        rule: "content-unfiled-while-categorized",
        detail: `Content Page "${n.label}" sits at root while a Category tier exists; every top-level Page must be filed under a Category.`,
      });
    }
  }
  return out;
}
