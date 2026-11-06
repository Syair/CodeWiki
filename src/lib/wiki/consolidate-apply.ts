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
  setParent,
  unionReferences,
  type PageDoc,
} from "@/lib/wiki/wiki-pages";
import type { CallerAuthority } from "@/lib/wiki/caller-authority";
import { roleOf, type PageType, type Role } from "@/lib/wiki/schema";
import { withStructuralChange } from "@/lib/wiki/commit";
import {
  prepareStructural,
  type PreparedPage,
  type PublicationIntent,
} from "@/lib/wiki/publication";
import { StructuralRefusal } from "@/lib/wiki/publication-errors";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { rewriteCrossLinkId } from "@/lib/wiki/crosslinks";
import { isAncestorId, parentIndex } from "@/lib/wiki/navigation-forest";

/** Consolidation only operates on pages that carry an id (ADR-0013). */
function identified(docs: PageDoc[]): PageDoc[] {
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
export type PageMergeResult = {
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
export type ApplyOptions = { cwd?: string; authority: CallerAuthority };

type PendingChange = {
  /** Each changed doc with the intent that explains its edit (ADR-0047). */
  write: Map<PageDoc, PublicationIntent>;
  delete: Set<string>;
};

function pendingChange(): PendingChange {
  return { write: new Map<PageDoc, PublicationIntent>(), delete: new Set<string>() };
}

function recordWrite(
  change: PendingChange,
  page: PageDoc,
  intent: PublicationIntent,
): void {
  if (change.delete.has(page.slug)) return;
  // A doc can be touched twice in one op — its body rebound *and* its parent
  // moved. The body edit is the stronger claim (it is what the gate inspects),
  // so it wins rather than being downgraded by a later move.
  if (change.write.get(page)?.kind === "link-rebind") return;
  change.write.set(page, intent);
}

function recordDelete(change: PendingChange, page: PageDoc): void {
  change.write.delete(page);
  change.delete.add(page.slug);
}

/**
 * Take the pending change through Publication. Consolidation asserts no new
 * evidence — a merge folds references that were already captured on the page it
 * dissolves — so nothing here re-anchors or recaptures; what it does need is
 * the gate over every body it rewrote.
 */
async function prepareChange(
  change: PendingChange,
  wikiDir: string,
  cwd: string,
  authority: CallerAuthority,
): Promise<{ write: PreparedPage[]; delete: string[] }> {
  const prepared = await prepareStructural(
    [...change.write].map(([doc, intent]) => ({
      slug: doc.slug,
      source: joinPage(doc.data, doc.body),
      intent,
      // A carry judges nothing against it, but every Publication write names
      // the Page it read (ADR-0059).
      prior: doc.source,
    })),
    { cwd, wikiDir, authority },
  );
  if (!prepared.ok) throw new StructuralRefusal(prepared);
  return { write: prepared.pages, delete: [...change.delete] };
}

/** A doc's structural role, read off the raw frontmatter it carries. */
function docRole(doc: PageDoc): Role {
  return roleOf({
    type: doc.data.type as PageType,
    role: doc.data.role as Role | undefined,
  });
}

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
  pages: PageDoc[],
  ancestorId: string,
  nodeId: string,
): boolean {
  const parents = parentIndex(
    pages.map((p) => ({ id: p.id, parent: (p.data.parent as string | null) ?? null })),
  );
  return isAncestorId(parents, ancestorId, nodeId);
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
): PageMergeResult {
  if (keep === dissolve) throw new Error("Cannot merge a page into itself");

  const keepPage = pages.find((p) => p.id === keep);
  const dissolvePage = pages.find((p) => p.id === dissolve);
  if (!keepPage) throw new Error(`Merge keep page ${keep} not found`);
  if (!dissolvePage) throw new Error(`Merge dissolve page ${dissolve} not found`);
  assertMergeableRole(keepPage, "keep");
  assertMergeableRole(dissolvePage, "dissolve");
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
    // The survivor is always written: its references changed even when nothing
    // links to the dissolved page. That fold is a content change, so it takes
    // the gated intent rather than the forest-only one.
    let intent: PublicationIntent | null =
      page.id === keep ? { kind: "link-rebind" } : null;
    if (rw.rewritten > 0) {
      page.body = rw.body;
      inboundRewritten += rw.rewritten;
      intent = { kind: "link-rebind" };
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
      intent ??= { kind: "structural-move" };
    }
    if (intent) recordWrite(change, page, intent);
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
  opts: ApplyOptions,
): Promise<PageMergeResult> {
  const cwd = opts.cwd ?? wikiDir;
  const { result } = await withStructuralChange(wikiDir, async (docs) => {
    const change = pendingChange();
    const result = applyMergeToPages(identified(docs), op, change);
    return { change: await prepareChange(change, wikiDir, cwd, opts.authority), result };
  });
  return result;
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
  recordWrite(change, target, { kind: "structural-move" });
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
  opts: ApplyOptions,
): Promise<{ slug: string }> {
  const cwd = opts.cwd ?? wikiDir;
  const { result } = await withStructuralChange(wikiDir, async (docs) => {
    const change = pendingChange();
    const result = applyReparentToPages(identified(docs), op, change);
    return { change: await prepareChange(change, wikiDir, cwd, opts.authority), result };
  });
  return result;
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
  opts: ApplyOptions,
): Promise<ApplyResults> {
  const cwd = opts.cwd ?? wikiDir;
  const { result } = await withStructuralChange(wikiDir, async (docs) => {
    const pages = identified(docs);
    const change = pendingChange();
    const merged: PageMergeResult[] = [];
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
    if (change.write.size === 0 && change.delete.size === 0) {
      return { change: {}, result: { merged, reparented, failed } };
    }
    let prepared: { write: PreparedPage[]; delete: string[] };
    try {
      prepared = await prepareChange(change, wikiDir, cwd, opts.authority);
    } catch (err) {
      // Publication can refuse a Page this change rewrote — a legacy body
      // that no longer renders, say. That is a new way for an approved batch
      // to fail, and this surface reports failures rather than throwing:
      // acceptance runs before any write, so nothing landed and the caller
      // gets the reason instead of a bare 500.
      failed.push({ op: "publication", error: message(err) });
      return { change: {}, result: { merged: [], reparented: [], failed } };
    }
    // A write or rebuild failure still throws, exactly as before — by then
    // the disk state is partial and only the caller can decide what to do.
    return { change: prepared, result: { merged, reparented, failed } };
  });
  return result;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
