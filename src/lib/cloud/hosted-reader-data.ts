import type { HostedWikiData } from "./contracts";

export type HostedNavPage = HostedWikiData["pages"][number] & { depth: number };

export function flattenHostedForest(pages: HostedWikiData["pages"]): HostedNavPage[] {
  const byParent = new Map<string | null, HostedWikiData["pages"]>();
  const ids = new Set(pages.map((page) => page.id));
  for (const page of pages) {
    const parent = page.parent && ids.has(page.parent) ? page.parent : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(page);
    byParent.set(parent, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  }
  const out: HostedNavPage[] = [];
  const visited = new Set<string>();
  const visit = (parent: string | null, depth: number) => {
    for (const page of byParent.get(parent) ?? []) {
      if (visited.has(page.id)) continue;
      visited.add(page.id);
      out.push({ ...page, depth });
      visit(page.id, depth + 1);
    }
  };
  visit(null, 0);
  // A cycle has no root; retain those Pages as isolated roots rather than hide them.
  for (const page of pages) {
    if (!visited.has(page.id)) out.push({ ...page, depth: 0 });
  }
  return out;
}

export function relatedHostedPages(
  currentId: string,
  routingMap: HostedWikiData["routingMap"],
): Array<{ id: string; slug: string; title: string; score: number }> {
  const current = routingMap.pages.find((page) => page.id === currentId);
  if (!current) return [];
  const references = new Set(current.references);
  return routingMap.pages
    .filter((page) => page.id !== currentId)
    .map((page) => ({
      id: page.id,
      slug: page.slug,
      title: page.title,
      score: page.references.reduce((sum, path) => sum + (references.has(path) ? 1 : 0), 0),
    }))
    .filter((page) => page.score > 0)
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, 8);
}
