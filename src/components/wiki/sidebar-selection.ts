type SidebarPage = {
  id: string | null | undefined;
  slug: string;
  parent: string | null | undefined;
};

/** Ancestor branches that must stay open for the active page to be visible. */
export function activeAncestorSlugs(
  pages: readonly SidebarPage[],
  currentSlug: string | null,
): Set<string> {
  const ancestors = new Set<string>();
  if (!currentSlug) return ancestors;

  const byId = new Map(
    pages.flatMap((page) => (page.id ? [[page.id, page] as const] : [])),
  );
  let current = pages.find((page) => page.slug === currentSlug);
  const seen = new Set<string>(current?.id ? [current.id] : []);

  while (current?.parent) {
    const parent = byId.get(current.parent);
    if (!parent || (parent.id && seen.has(parent.id))) break;
    ancestors.add(parent.slug);
    if (parent.id) seen.add(parent.id);
    current = parent;
  }

  return ancestors;
}
