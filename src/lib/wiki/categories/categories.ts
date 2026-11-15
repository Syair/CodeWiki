/**
 * The pure, deterministic core of the Category tier.
 *
 * A **Category** is a reference-less grouping Page that sits above every
 * otherwise-top-level Page as the bounded top of the navigation forest. This module owns the
 * decisions that must be auditable and agent-free: *whether* to categorize at
 * all (the size gate). Whether a forest is well-formed (the invariants the
 * validation gate enforces) is `validateForest` in `navigation-forest.ts`, below
 * every writer that checks it. The semantic grouping itself — which Pages belong
 * together — is agent-drawn and lives in the rollup pass, exactly as the Louvain
 * partition is mechanical while its Area *names* are agent-drawn.
 */

import type { Role } from "@/lib/wiki/page/schema";

/**
 * Below this many top-level Pages a wiki reads fine as a flat root list, so no
 * categories are minted and those Pages stay roots. Categorization only engages once
 * roots would otherwise sprawl past a comfortable "start here" count.
 */
export const DEFAULT_TARGET_ROOT_COUNT = 7;

/**
 * A Category should hold a legible number of direct child Pages. Above `max`, Consolidation
 * proposes a split; at/below `min`, a merge or dissolve. Soft targets — the
 * point is the self-balancing behavior, not the exact integers.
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
 * no-nesting rule, keeps a 3-Page root list out of a rejected single-root
 * spine.
 */
export function shouldCategorize(
  pageCount: number,
  targetRootCount: number = DEFAULT_TARGET_ROOT_COUNT,
): boolean {
  return pageCount > targetRootCount;
}
