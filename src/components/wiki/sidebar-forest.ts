import { useMemo } from "react";
import type { PageSummary } from "@/lib/wiki/store/read";
import type { PageType } from "@/lib/wiki/page/schema";
import { forestIndex, forestNavigator } from "@/lib/wiki/page/navigation-forest";
import { activeAncestorSlugs } from "./sidebar-selection";

/**
 * The Sidebar's forest presentation (COD-203) — how the navigation forest is
 * shaped, ordered, filtered, and expanded for the rail.
 *
 * Shape and ancestry are *not* decided here: they are the shared cycle-safe
 * Navigation forest policy (COD-199), so what the Sidebar expands and what the
 * Planning Brief includes are the same chain. What is local is presentation:
 * sibling order, which rows a filter keeps visible, and which branches are
 * collapsible.
 *
 * Pure and hook-only, so it can be exercised without rendering a rail, and
 * without pulling a server-only wiki dependency into the browser bundle — the
 * only lib imports are types and the pure forest Module.
 */

// Type no longer groups the sidebar (ADR-0013: navigation is a forest). It
// still orders roots and siblings so the Overview and Flows surface first.
const TYPE_ORDER: Record<PageType, number> = {
  overview: 0,
  flow: 1,
  module: 2,
  glossary: 3,
};

function byTypeThenTitle(a: PageSummary, b: PageSummary): number {
  return TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.title.localeCompare(b.title);
}

/**
 * Navigation forest (ADR-0013): roots + children-by-parent derived from the
 * `parent` pointers. Pre-migration pages (no id/parent) all read as roots, so
 * this degrades to a flat list until the first consolidation/migration runs.
 *
 * Pure and hoisted out of the render body so the sidebar can memoize it — a
 * drag on the resize gutter re-renders at pointer frequency, and rebuilding a
 * few hundred pages' Set, Map, and two `localeCompare` sorts per move event is
 * work the width change cannot possibly have invalidated.
 */
export function buildForest(pages: readonly PageSummary[]): {
  roots: PageSummary[];
  childrenByParent: Map<string, PageSummary[]>;
} {
  // Shape from the shared traversal policy (COD-199); sibling order is the
  // Sidebar's own presentation decision and stays here.
  const { roots, childrenByParent } = forestIndex(pages);
  roots.sort(byTypeThenTitle);
  for (const arr of childrenByParent.values()) arr.sort(byTypeThenTitle);
  return { roots, childrenByParent };
}

/**
 * Keep matching pages reachable in the forest by retaining their ancestor
 * path. The returned expanded set is intentionally separate from the user's
 * collapsed state so clearing a filter restores their previous choices.
 */
export function filterPages(
  pages: readonly PageSummary[],
  rawQuery: string,
): {
  pages: PageSummary[];
  matchedCount: number;
  expandedAncestors: Set<string>;
} {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) {
    return { pages: [...pages], matchedCount: pages.length, expandedAncestors: new Set() };
  }

  const forest = forestNavigator(pages);
  const matches = pages.filter((page) =>
    page.title.toLocaleLowerCase().includes(query),
  );
  const visibleSlugs = new Set<string>();
  const expandedAncestors = new Set<string>();

  for (const match of matches) {
    visibleSlugs.add(match.slug);
    if (!match.id) continue;
    // Same cycle-safe chain the active-page selection opens (COD-199), so a
    // filtered match and the page you then click agree on what to expand.
    for (const ancestor of forest.ancestors(match.id)) {
      visibleSlugs.add(ancestor.slug);
      expandedAncestors.add(ancestor.slug);
    }
  }

  return {
    pages: pages.filter((page) => visibleSlugs.has(page.slug)),
    matchedCount: matches.length,
    expandedAncestors,
  };
}

/**
 * Everything the rail needs to draw the forest for one (pages, filter,
 * selection) triple. Memoized per input because a drag on the resize gutter
 * re-renders at pointer frequency and cannot have invalidated any of it.
 */
export function useSidebarForest(input: {
  pages: readonly PageSummary[];
  currentSlug: string | null;
  filter: string;
  collapsed: ReadonlySet<string>;
}): {
  /** The pages the filter keeps — empty means "no matches", not "no pages". */
  visiblePages: PageSummary[];
  /** Roots and children of the *filtered* forest, in display order. */
  roots: PageSummary[];
  childrenByParent: Map<string, PageSummary[]>;
  /** Pages matching the filter; equals the corpus size when there is none. */
  matchedCount: number;
  /** Branches a filter forced open, separate from the user's collapsed set. */
  filterExpanded: Set<string>;
  /** Slugs of every page that has children — the collapsible branches. */
  branchSlugs: Set<string>;
  /** True when every branch is collapsed, so the toggle can say "expand all". */
  allBranchesCollapsed: boolean;
  /** The active page's ancestors, which must stay open to reveal it. */
  activeAncestors: Set<string>;
} {
  const { pages, currentSlug, filter, collapsed } = input;

  const { childrenByParent: allChildren } = useMemo(
    () => buildForest(pages),
    [pages],
  );
  const branchSlugs = useMemo(
    () =>
      new Set(
        pages
          .filter((page) => page.id && allChildren.has(page.id))
          .map((page) => page.slug),
      ),
    [allChildren, pages],
  );
  const {
    pages: visiblePages,
    matchedCount,
    expandedAncestors: filterExpanded,
  } = useMemo(() => filterPages(pages, filter), [filter, pages]);
  const { roots, childrenByParent } = useMemo(
    () => buildForest(visiblePages),
    [visiblePages],
  );
  const activeAncestors = useMemo(
    () => activeAncestorSlugs(pages, currentSlug),
    [pages, currentSlug],
  );

  return {
    visiblePages,
    roots,
    childrenByParent,
    matchedCount,
    filterExpanded,
    branchSlugs,
    allBranchesCollapsed:
      branchSlugs.size > 0 && [...branchSlugs].every((slug) => collapsed.has(slug)),
    activeAncestors,
  };
}
