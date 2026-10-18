import { forestNavigator } from "@/lib/wiki/links/navigation-forest";

type SidebarPage = {
  id: string | null | undefined;
  slug: string;
  parent: string | null | undefined;
};

/**
 * Ancestor branches that must stay open for the active page to be visible.
 * Walks the shared cycle-safe forest policy (COD-199), so the chain the
 * Sidebar opens and the chain the Planning Brief includes are the same chain.
 */
export function activeAncestorSlugs(
  pages: readonly SidebarPage[],
  currentSlug: string | null,
): Set<string> {
  if (!currentSlug) return new Set();
  const current = pages.find((page) => page.slug === currentSlug);
  if (!current?.id) return new Set();
  return new Set(
    forestNavigator(pages)
      .ancestors(current.id)
      .map((page) => page.slug),
  );
}
