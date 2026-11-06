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
 * A consolidation request is one structural change (`withStructuralChange`):
 * it loads the corpus once, applies all approved operations to that
 * in-memory snapshot, then commits the accumulated writes/deletes and routing
 * map once under the wiki write lock (ADR-0020).
 */

import {
  docParent,
  docRole,
  setParent,
  unionReferences,
  type PageDoc,
} from "@/lib/wiki/store/wiki-pages";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { withStructuralChange, type StructuralPass } from "@/lib/wiki/publication/commit";
import { StructuralRefusal } from "@/lib/wiki/publication/publication-errors";
import { isAncestorId, parentIndex } from "@/lib/wiki/page/navigation-forest";

/** Consolidation only operates on pages that carry an id (ADR-0013). */
function identified(docs: readonly PageDoc[]): PageDoc[] {
  return docs.filter((d) => d.id !== null);
}

/** One approved merge: dissolve one page id into another. The POST wire shape. */
export type MergeOp = { keep: string; dissolve: string };

/** One approved re-parent: move a page id under a new parent id. The POST wire shape. */
export type ReparentOp = { page: string; newParent: string };

/**
 * What folding one duplicate Page into its keeper did. Distinct from
 * {@link ScoutMergeResult} in `merge-run.ts`, which merges scout *proposals*
 * before any Page exists.
 */
type PageMergeResult = {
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
  merged: PageMergeResult[];
  reparented: ReparentOp[];
  failed: { op: string; error: string }[];
};

/**
 * How an apply runs. `authority` is who the writes act for (ADR-0059), named
 * by the transport that took the decision: the web app applies ops a person
 * chose, so it passes `human`; a lane that applied them unattended would say
 * so here, and Publication would judge it as one.
 */
type ApplyOptions = { cwd?: string; authority: CallerAuthority };

/**
 * Consolidation merges **content** Pages only.
 *
 * An Area's `references:` are the partition record itself (ADR-0030: "editing
 * an Area's jurisdiction is rewriting its overview's file citations"), so
 * dissolving one destroys Area identity and folding a Page into one re-draws
 * jurisdiction without the code graph ever being consulted. ADR-0030 *does*
 * dissolve Areas "via a Consolidation merge" — but it decides that from a live
 * Louvain partition matched by overlap, and it carries out its own dissolve
 * (`refresh-areas-apply`), so nothing legitimate reaches here. A Category is
 * likewise minted and dissolved by the rollup pass (ADR-0032).
 *
 * Refused at the op rather than only in the detector, per the rule the cycle
 * guards follow: the manual organize modal lets a user name any target by hand,
 * and an approved proposal can be applied against a corpus that has moved.
 */
function assertMergeableRole(doc: PageDoc, side: "keep" | "dissolve"): void {
  const role = docRole(doc);
  if (role === "content") return;
  const owner =
    role === "area"
      ? "Area jurisdiction belongs to Refresh Areas"
      : "the Category tier belongs to the Category pass";
  throw new Error(
    side === "dissolve"
      ? `Cannot dissolve "${doc.slug}": it is ${role === "area" ? "an Area" : "a Category"} — ${owner}.`
      : `Cannot merge into "${doc.slug}": it is ${role === "area" ? "an Area" : "a Category"} — ${owner}.`,
  );
}

/**
 * True if `ancestorId` is `nodeId` or any of its ancestors. The shared
 * predicate the Consolidation detector pre-screens with (COD-199), so an
 * approved proposal never trips a guard the detector thought it had cleared.
 */
function isAncestor(
  pages: readonly PageDoc[],
  ancestorId: string,
  nodeId: string,
): boolean {
  const parents = parentIndex(pages.map((p) => ({ id: p.id, parent: docParent(p) })));
  return isAncestorId(parents, ancestorId, nodeId);
}

/**
 * Apply one merge to the pass. Every validation is completed before the first
 * mutation, so a failed operation leaves both the corpus and the pending
 * change unchanged and later approved operations can continue.
 */
function applyMergeToPages(pass: StructuralPass, { keep, dissolve }: MergeOp): PageMergeResult {
  if (keep === dissolve) throw new Error("Cannot merge a page into itself");

  const pages = identified(pass.docs);
  const keepPage = pages.find((p) => p.id === keep);
  const dissolvePage = pages.find((p) => p.id === dissolve);
  if (!keepPage) throw new Error(`Merge keep page ${keep} not found`);
  if (!dissolvePage) throw new Error(`Merge dissolve page ${dissolve} not found`);
  assertMergeableRole(keepPage, "keep");
  assertMergeableRole(dissolvePage, "dissolve");
  // Dissolving a *deeper* ancestor of the survivor cannot be repaired by
  // inheritance: the ancestor's child that still sits above the survivor would
  // be re-parented onto it, closing a cycle. Refuse, as a re-parent does.
  if (isAncestor(pages, dissolve, keep) && docParent(keepPage) !== dissolve) {
    throw new Error("Merge would create a cycle");
  }

  unionReferences(keepPage, dissolvePage);
  // The survivor is always written: its references changed even when nothing
  // links to the dissolved page. That fold is a content change, so it takes
  // the gated intent rather than the forest-only one.
  pass.write(keepPage, { kind: "link-rebind" });
  const { rebound, reparented } = pass.dissolve(dissolvePage, keep);

  return {
    keepSlug: keepPage.slug,
    dissolvedSlug: dissolvePage.slug,
    inboundRewritten: rebound,
    childrenReparented: reparented,
  };
}

/**
 * Apply one re-parent to the pass. Validation precedes the parent mutation so
 * an invalid op leaves the shared working snapshot untouched.
 */
function applyReparentToPages(pass: StructuralPass, { page, newParent }: ReparentOp): void {
  if (page === newParent) throw new Error("Cannot re-parent a page under itself");

  const pages = identified(pass.docs);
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
  pass.write(target, { kind: "structural-move" });
}

/**
 * Apply an approved consolidation proposal end to end, with its ordering
 * invariant and partial-failure accounting. **Merges run
 * first**: a merge consumes a page that a later re-parent might reference, so
 * doing them first keeps re-parent targets valid. A failing op is recorded in
 * `failed` and the rest still run — one bad op must not abort the approved rest
 * (the caller advances the consolidation marker regardless). Callers: the
 * consolidate route's `apply`, driving the consolidate view and organize modal.
 */
export async function applyConsolidation(
  wikiDir: string,
  ops: { merges: MergeOp[]; reparents: ReparentOp[] },
  opts: ApplyOptions,
): Promise<ApplyResults> {
  const failed: ApplyResults["failed"] = [];
  try {
    const { result } = await withStructuralChange(
      { cwd: opts.cwd ?? wikiDir, wikiDir, authority: opts.authority },
      async (pass) => {
        const merged: PageMergeResult[] = [];
        const reparented: ReparentOp[] = [];
        for (const m of ops.merges) {
          try {
            merged.push(applyMergeToPages(pass, m));
          } catch (err) {
            failed.push({ op: `merge ${m.dissolve}→${m.keep}`, error: message(err) });
          }
        }
        for (const r of ops.reparents) {
          try {
            applyReparentToPages(pass, r);
            reparented.push(r);
          } catch (err) {
            failed.push({ op: `reparent ${r.page}→${r.newParent}`, error: message(err) });
          }
        }
        // One writes-before-deletes commit and one routing-map rebuild for
        // the whole request. Failed operations never touched the pass.
        return { merged, reparented, failed };
      },
    );
    return result;
  } catch (err) {
    // Publication can refuse a Page this change rewrote — a legacy body that
    // no longer renders, say. That is a new way for an approved batch to
    // fail, and this surface reports failures rather than throwing:
    // acceptance runs before any write, so nothing landed and the caller gets
    // the reason instead of a bare 500. A write or rebuild failure still
    // throws: by then the disk state is partial and only the caller can
    // decide what to do.
    if (!(err instanceof StructuralRefusal)) throw err;
    failed.push({ op: "publication", error: message(err) });
    return { merged: [], reparented: [], failed };
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
