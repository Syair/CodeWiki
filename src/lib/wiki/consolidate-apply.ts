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
 * A consolidation request loads the corpus once, applies all approved
 * operations to that in-memory snapshot, then commits the accumulated
 * writes/deletes and routing map once under the wiki write lock (ADR-0020).
 * Single-operation callers use the same pure helpers inside their own
 * lock/commit boundary.
 */

import {
  loadPageDocs,
  setParent,
  unionReferences,
  type PageDoc,
} from "@/lib/wiki/wiki-pages";
import { commitStructuralChangeUnlocked } from "@/lib/wiki/commit";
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

type PendingChange = {
  write: Set<PageDoc>;
  delete: Set<string>;
};

function pendingChange(): PendingChange {
  return { write: new Set<PageDoc>(), delete: new Set<string>() };
}

function recordWrite(change: PendingChange, page: PageDoc): void {
  if (!change.delete.has(page.slug)) change.write.add(page);
}

function recordDelete(change: PendingChange, page: PageDoc): void {
  change.write.delete(page);
  change.delete.add(page.slug);
}

function materializeChange(change: PendingChange): {
  write: PageDoc[];
  delete: string[];
} {
  return { write: [...change.write], delete: [...change.delete] };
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
 * Apply one merge to a mutable corpus. Every validation is completed before
 * the first mutation, so a failed operation leaves both the corpus and the
 * pending commit unchanged and later approved operations can continue.
 */
function applyMergeToPages(
  pages: PageDoc[],
  { keep, dissolve }: MergeOp,
  change: PendingChange,
): MergeResult {
  if (keep === dissolve) throw new Error("Cannot merge a page into itself");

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

  // Compute all pure rewrites before the first mutation. This keeps the helper
  // atomic even if a future rewrite implementation gains a validation throw.
  const effects = pages
    .filter((page) => page.id !== dissolve)
    .map((page) => ({
      page,
      rw: rewriteCrossLinkId(page.body, dissolve, keep),
      child: page.data.parent === dissolve,
    }));

  // Fold the dissolved page's references into the survivor.
  unionReferences(keepPage, dissolvePage);

  // Repoint inbound cross-links and child pages to the survivor. The keep page
  // is always written because its references changed, even with no inbound ids.
  let inboundRewritten = 0;
  let childrenReparented = 0;
  for (const { page, rw, child } of effects) {
    let touched = page.id === keep;
    if (rw.rewritten > 0) {
      page.body = rw.body;
      inboundRewritten += rw.rewritten;
      touched = true;
    }
    if (child) {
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
    if (touched) recordWrite(change, page);
  }

  // Remove the dissolved doc from the working corpus so subsequent approved
  // operations see the same state that the final commit will publish.
  const dissolvedIndex = pages.indexOf(dissolvePage);
  if (dissolvedIndex >= 0) pages.splice(dissolvedIndex, 1);
  recordDelete(change, dissolvePage);

  return {
    keepSlug: keepPage.slug,
    dissolvedSlug: dissolvePage.slug,
    inboundRewritten,
    childrenReparented,
  };
}

/**
 * Merge `dissolve` into `keep`: fold its references into keep, repoint every
 * inbound cross-link and child page to keep, then delete it. Throws if either
 * id is missing, if they're the same page, or if the merge would close a
 * parent cycle.
 */
export async function applyMerge(
  wikiDir: string,
  op: MergeOp,
): Promise<MergeResult> {
  return withWikiWrite(wikiDir, async () => {
    const pages = await loadPages(wikiDir);
    const change = pendingChange();
    const result = applyMergeToPages(pages, op, change);
    await commitStructuralChangeUnlocked(wikiDir, materializeChange(change));
    return result;
  });
}

/**
 * Apply one re-parent to a mutable corpus. Validation precedes the parent
 * mutation so an invalid op leaves the shared working snapshot untouched.
 */
function applyReparentToPages(
  pages: PageDoc[],
  { page, newParent }: ReparentOp,
  change: PendingChange,
): { slug: string } {
  if (page === newParent) throw new Error("Cannot re-parent a page under itself");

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
  recordWrite(change, target);
  return { slug: target.slug };
}

/**
 * Re-parent `page` under `newParent`. Throws if either is missing, if they're
 * the same, or if the move would create a cycle (newParent is `page` or a
 * descendant of it).
 */
export async function applyReparent(
  wikiDir: string,
  op: ReparentOp,
): Promise<{ slug: string }> {
  return withWikiWrite(wikiDir, async () => {
    // The corpus snapshot and the structural commit share one lock. Loading
    // before it lets a concurrent edit be overwritten by this stale target.
    const pages = await loadPages(wikiDir);
    const change = pendingChange();
    const result = applyReparentToPages(pages, op, change);
    // This callback already owns the lock; avoid a nested lock boundary while
    // retaining the structural commit's write-before-delete/map guarantees.
    await commitStructuralChangeUnlocked(wikiDir, materializeChange(change));
    return result;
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
  return withWikiWrite(wikiDir, async () => {
    const pages = await loadPages(wikiDir);
    const change = pendingChange();
    const merged: MergeResult[] = [];
    const reparented: ReparentOp[] = [];
    const failed: ApplyResults["failed"] = [];

    // Merges run first: a merge consumes a page that a later re-parent might
    // reference, so doing them first keeps re-parent targets valid.
    for (const m of ops.merges) {
      try {
        merged.push(applyMergeToPages(pages, m, change));
      } catch (err) {
        failed.push({ op: `merge ${m.dissolve}→${m.keep}`, error: message(err) });
      }
    }
    for (const r of ops.reparents) {
      try {
        applyReparentToPages(pages, r, change);
        reparented.push(r);
      } catch (err) {
        failed.push({ op: `reparent ${r.page}→${r.newParent}`, error: message(err) });
      }
    }

    // One writes-before-deletes commit and one routing-map rebuild for the
    // whole request. Failed operations never touched `pages` or `change`.
    if (change.write.size > 0 || change.delete.size > 0) {
      await commitStructuralChangeUnlocked(wikiDir, materializeChange(change));
    }
    return { merged, reparented, failed };
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
