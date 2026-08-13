/**
 * Discarding a reviewed page from the queue (ADR-0021).
 *
 * Discard deletes a freshly-grown page the user rejected. It is human-initiated,
 * so it needs no consolidation proposal (ADR-0015's gate is for AI-*proposed*
 * structural change) — but it is still a destructive structural act, so it is
 * "warn-and-promote":
 *
 *   - **Warn** on inbound id-links. Unlike a merge, discard has no target to
 *     repoint links to, so it never rewrites them. The route surfaces the count
 *     and lets the user proceed (links go dangling — recoverable via git, the
 *     undo) or cancel and merge instead. We never silently break links.
 *   - **Promote** children up one level: any sub-page of the discarded page is
 *     re-parented to the discarded page's parent (its grandparent, or a root if
 *     the discarded page was a root) so nothing is orphaned or lost.
 *
 * git is the undo for the delete itself, consistent with consolidation merge.
 */

import { loadPageDocs, setParent, type PageDoc } from "@/lib/wiki/wiki-pages";
import { commitStructuralChangeUnlocked } from "@/lib/wiki/commit";
import { extractCrossLinkIds } from "@/lib/wiki/crosslinks";
import { withWikiWrite } from "@/lib/wiki/expand-lock";

export type DiscardInspection = {
  found: boolean;
  slug: string | null;
  /** Pages that cross-link the discarded page by id — they'll dangle on delete. */
  inboundTitles: string[];
  /** Sub-pages that would be re-parented up one level. */
  childCount: number;
};

/** Look before leaping: how disruptive is discarding this page id? */
export async function inspectDiscard(
  wikiDir: string,
  pageId: string,
): Promise<DiscardInspection> {
  const pages = await loadPageDocs(wikiDir);
  const target = pages.find((p) => p.id === pageId);
  if (!target) {
    return { found: false, slug: null, inboundTitles: [], childCount: 0 };
  }
  const inboundTitles: string[] = [];
  let childCount = 0;
  for (const page of pages) {
    if (page.id === pageId) continue;
    if (extractCrossLinkIds(page.body).includes(pageId)) {
      inboundTitles.push((page.data.title as string) ?? page.slug);
    }
    if (page.data.parent === pageId) childCount++;
  }
  return {
    found: true,
    slug: target.slug,
    inboundTitles: inboundTitles.sort(),
    childCount,
  };
}

export type DiscardResult = {
  slug: string;
  childrenReparented: number;
  /** Inbound links left dangling — surfaced so the caller can report them. */
  inboundDangling: number;
};

/**
 * Re-parent the discarded page's children up one level, delete it, and rebuild
 * the routing map. Does NOT rewrite inbound links (discard has no merge target);
 * the caller is expected to have warned about any. Throws if the id isn't found.
 */
export async function applyDiscard(
  wikiDir: string,
  pageId: string,
): Promise<DiscardResult> {
  return withWikiWrite(wikiDir, async () => {
    // Load the corpus only after taking the same lock as the commit. Otherwise
    // a concurrent page write can be reverted by the stale child snapshot.
    const pages = await loadPageDocs(wikiDir);
    const target = pages.find((p) => p.id === pageId);
    if (!target) throw new Error(`Discard page ${pageId} not found`);

    const newParent = (target.data.parent as string | undefined) ?? null;

    // Promote children to the discarded page's parent (a root if it had none).
    let inboundDangling = 0;
    const reparented: PageDoc[] = [];
    for (const page of pages) {
      if (page.id === pageId) continue;
      if (extractCrossLinkIds(page.body).includes(pageId)) inboundDangling++;
      if (page.data.parent === pageId) {
        setParent(page, newParent);
        reparented.push(page);
      }
    }

    // Write the promoted children, then delete the target (writes-before-delete),
    // then rebuild the map — the shared structural-commit tail. The unlocked
    // primitive is used because this callback already owns the write lock.
    await commitStructuralChangeUnlocked(wikiDir, {
      write: reparented,
      delete: [target.slug],
    });

    return {
      slug: target.slug,
      childrenReparented: reparented.length,
      inboundDangling,
    };
  });
}
