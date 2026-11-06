/**
 * Apply a Category plan to disk (ADR-0032): mint the reference-less Category
 * grouping pages and re-parent each top-level Page under its Category. This is
 * the structural write behind Consolidation's ownership of the Category tier.
 *
 * A Category page is deliberately thin: `type: overview` + `role: category`,
 * `provenance: structural` (so it never enters the Review queue), **no
 * references** (so Coverage never sees it), and a short authored intro as its
 * body. The mechanical child-Page index is rendered from the forest at read
 * time — never authored here, so it cannot rot (ADR-0032).
 */

import { docParent, setParent, type PageDoc } from "@/lib/wiki/store/wiki-pages";
import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { withStructuralChange, type StructuralPass } from "@/lib/wiki/publication/commit";
import type { CategoryPlan } from "./category-rollup";

export type CreatedCategory = { id: string; slug: string; title: string };

/** Re-file every Page of `pageIds` still in the corpus under `categoryId`. */
function fileUnder(
  pass: StructuralPass,
  docById: ReadonlyMap<string | null, PageDoc>,
  pageIds: readonly string[],
  categoryId: string,
): void {
  for (const pageId of pageIds) {
    const doc = docById.get(pageId);
    if (!doc) continue; // a page that vanished between plan and apply — skip.
    // Nothing it says or cites changes, so the move asserts no evidence and
    // there is nothing new to render.
    setParent(doc, categoryId);
    pass.write(doc, { kind: "structural-move" });
  }
}

type RebalanceOutcome = {
  created: CreatedCategory[];
  /** Ids of existing Category pages whose title/intro/membership was refreshed in place. */
  reused: string[];
  /** Ids of existing Category pages deleted (nothing in the new plan claimed them). */
  dissolved: string[];
};

/**
 * Apply a rebalanced plan (ADR-0032, slice 2c), reconciling against the
 * existing tier — a matched Category keeps its id and slug (title + intro
 * refreshed in place), an unmatched proposal is created, and an existing
 * Category nothing claimed is dissolved. With no existing tier every proposal
 * is created, which is the fresh seed. Every selected Page is re-parented under its Category. `matches[i]` is the
 * existing Category id proposal `i` reuses (or null ⇒ new), from `matchCategories`.
 *
 * One structural change for the whole tier: reconciling it is a read of the
 * whole corpus followed by many writes, so nothing may interleave, and one
 * refused Page refuses the pass (a half-built tier is a state nobody
 * approved). `docs` + `corpusFingerprint` are the planning read, reused under
 * the lock only while the corpus still matches it.
 */
export async function applyRebalance(input: {
  wikiDir: string;
  plan: CategoryPlan;
  matches: (string | null)[];
  dissolved: string[];
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /**
   * Who the pass acts for: the web app acts for a person, and `pnpm
   * categorize` only on an interactive terminal (ADR-0059, "Unattended runs
   * and the CLI").
   */
  authority: CallerAuthority;
  git?: GitPort;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<RebalanceOutcome> {
  const { result } = await withStructuralChange(
    {
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      git: input.git,
      now: input.now,
      ...(input.docs ? { snapshot: { docs: input.docs, corpusFingerprint: input.corpusFingerprint } } : {}),
    },
    (pass) => planRebalance(pass, input),
  );
  return result;
}

/** Decide the tier on the pass: the lock, the read and the commit are its own. */
async function planRebalance(
  pass: StructuralPass,
  { plan, matches, dissolved }: { plan: CategoryPlan; matches: (string | null)[]; dissolved: string[] },
): Promise<RebalanceOutcome> {
  const docs = pass.docs;
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const created: CreatedCategory[] = [];
  const reused: string[] = [];
  const oldMembersByCategory = new Map<string, Set<string>>();
  for (const categoryId of dissolved) {
    oldMembersByCategory.set(
      categoryId,
      new Set(
        docs
          .filter((doc) => docParent(doc) === categoryId)
          .map((doc) => doc.id)
          .filter((id): id is string => typeof id === "string"),
      ),
    );
  }
  const finalCategoryIds: string[] = [];

  for (let i = 0; i < plan.categories.length; i++) {
    const cat = plan.categories[i];
    const existingId = matches[i];
    const existingDoc = existingId ? docById.get(existingId) : undefined;

    let categoryId: string;
    if (existingDoc) {
      // Reuse in place: same id + slug, refreshed title + membership-driven
      // intro. Created by intent, but over a Category on disk, so it is judged
      // against the Page that stands there: its anchor is restamped (I6), and
      // an Unattended pass may not rewrite it at all (ADR-0059).
      categoryId = existingDoc.id as string;
      existingDoc.data.title = cat.title;
      existingDoc.data.references = [];
      // The seed intro, as a create writes it; the child-Page list is
      // rendered from the forest, never written into the body.
      existingDoc.body = `${cat.purpose.trim()}\n`;
      pass.write(existingDoc, {
        kind: "category-create",
        identity: { id: categoryId, purpose: cat.purpose },
      });
      reused.push(categoryId);
    } else {
      const doc = await pass.create({ title: cat.title, role: "category", purpose: cat.purpose });
      categoryId = doc.id as string;
      created.push({ id: categoryId, slug: doc.slug, title: cat.title });
    }
    finalCategoryIds[i] = categoryId;
    fileUnder(pass, docById, cat.pageIds, categoryId);
  }

  // Dissolve Categories no proposal claimed. Their Pages were re-parented
  // above; links into each are rebound to the Category that took most of its
  // members, or unwrapped when none did.
  const dissolving = dissolved
    .map((id) => docById.get(id))
    .filter((doc): doc is PageDoc => doc !== undefined);
  for (const doc of dissolving) {
    const previousMembers = oldMembersByCategory.get(doc.id as string) ?? new Set<string>();
    let successor: string | null = null;
    let bestOverlap = 0;
    for (let i = 0; i < plan.categories.length; i++) {
      const overlap = plan.categories[i].pageIds.filter((pageId) =>
        previousMembers.has(pageId),
      ).length;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        successor = finalCategoryIds[i] ?? null;
      }
    }
    pass.dissolve(doc, successor);
  }

  return { created, reused, dissolved: dissolving.map((doc) => doc.id as string) };
}
