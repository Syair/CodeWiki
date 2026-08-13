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
 *
 * Each op is load → mutate in memory → commit, so it runs under the wiki write
 * lock (ADR-0020) from the load onwards: without that, a page write landing
 * between an op's load and its commit is silently overwritten by the stale copy
 * the op is holding — or, for the dissolved page, deleted outright.
 */

import {
  loadPageDocs,
  setParent,
  unionReferences,
  type PageDoc,
} from "@/lib/wiki/wiki-pages";
import {
  commitStructuralChange,
  commitStructuralChangeUnlocked,
} from "@/lib/wiki/commit";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { rewriteCrossLinkId } from "@/lib/wiki/crosslinks";

/** Consolidation only operates on pages that carry an id (ADR-0013). */
async function loadPages(wikiDir: string): Promise<PageDoc[]> {
  return (await loadPageDocs(wikiDir)).filter((d) => d.id !== null);
}

/** One approved merge: dissolve one page id into another. The POST wire shape. */
export type MergeOp = { keep: string; dissolve: string };

/** One approved re-parent: move a page id under a new parent id. The POST wire shape. */
export type ReparentOp = { page: string; newParent: string };

export type MergeResult = {
  keepSlug: string;
  dissolvedSlug: string;
  inboundRewritten: number;
  childrenReparented: number;
};

/**
 * What one apply call reports back — the shared contract between the
 * /api/consolidate route and its two callers (consolidate view, organize
 * modal). Per-op failures are collected, not thrown: one bad op must not
 * abort the approved rest.
 */
export type ApplyResults = {
  merged: MergeResult[];
  reparented: ReparentOp[];
  failed: { op: string; error: string }[];
};

/**
 * Merge `dissolve` into `keep`: fold its references into keep, repoint every
 * inbound cross-link and child page to keep, then delete it. Throws if either
 * id is missing, if they're the same page, or if the merge would close a
 * parent cycle.
 *
 * Merging a page into its **own child** is legal and common (the detector picks
 * the survivor by reference count, with no forest awareness): the survivor then
 * inherits the dissolved page's parent instead of becoming its own parent — a
 * self-cycle would hide it and its whole subtree from the navigation forest.
 */
export async function applyMerge(
  wikiDir: string,
  { keep, dissolve }: MergeOp,
): Promise<MergeResult> {
  if (keep === dissolve) throw new Error("Cannot merge a page into itself");

  return withWikiWrite(wikiDir, async () => {
    const pages = await loadPages(wikiDir);
    const keepPage = pages.find((p) => p.id === keep);
    const dissolvePage = pages.find((p) => p.id === dissolve);
    if (!keepPage) throw new Error(`Merge keep page ${keep} not found`);
    if (!dissolvePage) throw new Error(`Merge dissolve page ${dissolve} not found`);
    // Dissolving a *deeper* ancestor of the survivor cannot be repaired by
    // inheritance: the ancestor's child that still sits above the survivor would
    // be re-parented onto it, closing a cycle. Refuse, as applyReparent does.
    if (isAncestor(pages, dissolve, keep) && keepPage.data.parent !== dissolve) {
      throw new Error("Merge would create a cycle");
    }

    // 1. Fold the dissolved page's references into the survivor.
    unionReferences(keepPage, dissolvePage);

    // 2. Repoint every inbound cross-link and child page to the survivor. We
    //    rewrite the keep page too (it may have linked the dissolved page).
    let inboundRewritten = 0;
    let childrenReparented = 0;
    const changed: PageDoc[] = [];
    for (const page of pages) {
      if (page.id === dissolve) continue;
      let touched = page.id === keep; // keep always rewrites (references changed)
      const rw = rewriteCrossLinkId(page.body, dissolve, keep);
      if (rw.rewritten > 0) {
        page.body = rw.body;
        inboundRewritten += rw.rewritten;
        touched = true;
      }
      if (page.data.parent === dissolve) {
        if (page.id === keep) {
          // The survivor was the dissolved page's child: it inherits its parent
          // (a root when the dissolved page had none), never itself.
          setParent(page, (dissolvePage.data.parent as string) ?? null);
        } else {
          setParent(page, keep);
          childrenReparented++;
        }
        touched = true;
      }
      if (touched) changed.push(page);
    }

    // 3. Commit: write the survivors, then delete the dissolved page (writes
    //    precede the delete so nothing dangles), then rebuild the map.
    await commitStructuralChange(wikiDir, {
      write: changed,
      delete: [dissolvePage.slug],
    });

    return {
      keepSlug: keepPage.slug,
      dissolvedSlug: dissolvePage.slug,
      inboundRewritten,
      childrenReparented,
    };
  });
}

/** True if `ancestorId` is `nodeId` or any of its ancestors in the forest. */
function isAncestor(
  pages: PageDoc[],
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
  { page, newParent }: ReparentOp,
): Promise<{ slug: string }> {
  if (page === newParent) throw new Error("Cannot re-parent a page under itself");

  return withWikiWrite(wikiDir, async () => {
    // The corpus snapshot and the structural commit share one lock. Loading
    // before it lets a concurrent edit be overwritten by this stale target.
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

    setParent(target, newParent);
    // This callback already owns the lock; avoid a nested lock boundary while
    // retaining commitStructuralChange as the lock-taking public entry point.
    await commitStructuralChangeUnlocked(wikiDir, { write: [target] });
    return { slug: target.slug };
  });
}

/**
 * Apply an approved consolidation proposal end to end — the ordering invariant
 * and partial-failure accounting the HTTP route used to hold. **Merges run
 * first**: a merge consumes a page that a later re-parent might reference, so
 * doing them first keeps re-parent targets valid. A failing op is recorded in
 * `failed` and the rest still run — one bad op must not abort the approved rest
 * (the caller advances the consolidation marker regardless). Callers: the
 * consolidate route's `apply`, driving the consolidate view and organize modal.
 */
export async function applyConsolidation(
  wikiDir: string,
  ops: { merges: MergeOp[]; reparents: ReparentOp[] },
): Promise<ApplyResults> {
  const merged: MergeResult[] = [];
  const reparented: ReparentOp[] = [];
  const failed: ApplyResults["failed"] = [];

  for (const m of ops.merges) {
    try {
      merged.push(await applyMerge(wikiDir, m));
    } catch (err) {
      failed.push({ op: `merge ${m.dissolve}→${m.keep}`, error: message(err) });
    }
  }
  for (const r of ops.reparents) {
    try {
      await applyReparent(wikiDir, r);
      reparented.push(r);
    } catch (err) {
      failed.push({ op: `reparent ${r.page}→${r.newParent}`, error: message(err) });
    }
  }

  return { merged, reparented, failed };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
