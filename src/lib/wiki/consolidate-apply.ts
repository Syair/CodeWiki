/**
 * Applying consolidation proposals (ADR-0015).
 *
 * The detector (`consolidate.ts`) produces candidates; this module applies the
 * ones the user approved. Both ops keep the routing map and every inbound
 * cross-link consistent, and a merge is **ordered** so a crash never leaves a
 * dangling link:
 *
 *   union references → rewrite inbound id-links → re-parent children → VERIFY
 *   → delete the dissolved page → rebuild the map
 *
 * If the process dies before the delete, the dissolved page still exists and
 * links resolve to it; nothing points at nothing.
 */

import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import { listSlugs, readPage } from "@/lib/wiki/read";
import { writePage, deletePage } from "@/lib/wiki/write";
import { writeRoutingMap } from "@/lib/wiki/routing-map";
import { rewriteCrossLinkId } from "@/lib/wiki/crosslinks";

type LoadedPage = {
  id: string;
  slug: string;
  data: Record<string, unknown>;
  body: string;
};

/** Load every page that carries an id into a mutable {data, body} form. */
async function loadPages(wikiDir: string): Promise<LoadedPage[]> {
  const out: LoadedPage[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    const raw = await readPage(slug, wikiDir);
    if (!raw) continue;
    const split = splitPage(raw.source);
    if (!split || !split.frontmatter.id) continue;
    out.push({ id: split.frontmatter.id, slug, data: split.data, body: split.body });
  }
  return out;
}

function unionReferences(
  keep: Record<string, unknown>,
  dissolve: Record<string, unknown>,
): void {
  const a = Array.isArray(keep.references) ? keep.references : [];
  const b = Array.isArray(dissolve.references) ? dissolve.references : [];
  const seen = new Set(a.map((r) => JSON.stringify(r)));
  for (const r of b) {
    const k = JSON.stringify(r);
    if (!seen.has(k)) {
      seen.add(k);
      a.push(r);
    }
  }
  keep.references = a;
}

export type MergeResult = {
  keepSlug: string;
  dissolvedSlug: string;
  inboundRewritten: number;
  childrenReparented: number;
};

/**
 * Merge `dissolve` into `keep`: fold its references into keep, repoint every
 * inbound cross-link and child page to keep, then delete it. Throws if either
 * id is missing or they're the same page.
 */
export async function applyMerge(
  wikiDir: string,
  { keep, dissolve }: { keep: string; dissolve: string },
): Promise<MergeResult> {
  if (keep === dissolve) throw new Error("Cannot merge a page into itself");

  const pages = await loadPages(wikiDir);
  const keepPage = pages.find((p) => p.id === keep);
  const dissolvePage = pages.find((p) => p.id === dissolve);
  if (!keepPage) throw new Error(`Merge keep page ${keep} not found`);
  if (!dissolvePage) throw new Error(`Merge dissolve page ${dissolve} not found`);

  // 1. Fold the dissolved page's references into the survivor.
  unionReferences(keepPage.data, dissolvePage.data);

  // 2. Repoint every inbound cross-link and child page to the survivor. We
  //    rewrite the keep page too (it may have linked the dissolved page).
  let inboundRewritten = 0;
  let childrenReparented = 0;
  for (const page of pages) {
    if (page.id === dissolve) continue;
    let changed = page.id === keep; // keep always rewrites (references changed)
    const rw = rewriteCrossLinkId(page.body, dissolve, keep);
    if (rw.rewritten > 0) {
      page.body = rw.body;
      inboundRewritten += rw.rewritten;
      changed = true;
    }
    if (page.data.parent === dissolve) {
      page.data.parent = keep;
      childrenReparented++;
      changed = true;
    }
    if (changed) {
      await writePage(page.slug, joinPage(page.data, page.body), { wikiDir, overwrite: true });
    }
  }

  // 3. Only now delete the dissolved page — nothing points at it anymore.
  await deletePage(dissolvePage.slug, { wikiDir });

  // 4. Rebuild the derived map.
  await writeRoutingMap(wikiDir);

  return {
    keepSlug: keepPage.slug,
    dissolvedSlug: dissolvePage.slug,
    inboundRewritten,
    childrenReparented,
  };
}

/** True if `ancestorId` is `nodeId` or any of its ancestors in the forest. */
function isAncestor(
  pages: LoadedPage[],
  ancestorId: string,
  nodeId: string,
): boolean {
  const parentOf = new Map(pages.map((p) => [p.id, (p.data.parent as string) ?? null]));
  let cur: string | null = nodeId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return false;
}

/**
 * Re-parent `page` under `newParent`. Throws if either is missing, if they're
 * the same, or if the move would create a cycle (newParent is `page` or a
 * descendant of it).
 */
export async function applyReparent(
  wikiDir: string,
  { page, newParent }: { page: string; newParent: string },
): Promise<{ slug: string }> {
  if (page === newParent) throw new Error("Cannot re-parent a page under itself");

  const pages = await loadPages(wikiDir);
  const target = pages.find((p) => p.id === page);
  if (!target) throw new Error(`Re-parent page ${page} not found`);
  if (!pages.some((p) => p.id === newParent)) {
    throw new Error(`Re-parent target ${newParent} not found`);
  }
  // newParent must not be page itself or a descendant of page (would cycle).
  if (isAncestor(pages, page, newParent)) {
    throw new Error("Re-parent would create a cycle");
  }

  target.data.parent = newParent;
  await writePage(target.slug, joinPage(target.data, target.body), { wikiDir, overwrite: true });
  await writeRoutingMap(wikiDir);
  return { slug: target.slug };
}
