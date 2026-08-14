/**
 * Apply a Category plan to disk (ADR-0032): mint the reference-less Category
 * grouping pages and re-parent each top-level Page under its Category. This is
 * the structural write behind Consolidation's ownership of the Category tier —
 * it creates the grouping pages the glossary long reserved.
 *
 * A Category page is deliberately thin: `type: overview` + `role: category`,
 * `provenance: structural` (so it never enters the Review queue), **no
 * references** (so Coverage never sees it), and a short authored intro as its
 * body. The mechanical child-Page index is rendered from the forest at read
 * time — never authored here, so it cannot rot (ADR-0032).
 */

import { unlink } from "node:fs/promises";
import { joinPage } from "@/lib/drift/frontmatter";
import { loadPageDocs, type PageDoc } from "@/lib/wiki/wiki-pages";
import { pageCorpusFingerprint } from "@/lib/wiki/search-index";
import { newPageId } from "@/lib/wiki/id";
import { slugify } from "@/lib/wiki/slug";
import { isValidSlug } from "@/lib/wiki/read";
import { writePage } from "@/lib/wiki/write";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import type { CategoryPlan } from "@/lib/wiki/category-rollup";
import {
  rewriteCrossLinkId,
  unwrapCrossLinkId,
} from "@/lib/wiki/crosslinks";

export type CreatedCategory = { id: string; slug: string; title: string };

type CorpusSnapshot = {
  /** Mutable docs are request-local only; never retain this across calls. */
  docs?: PageDoc[];
  /** Fingerprint captured around the planning load. Required to reuse docs. */
  corpusFingerprint?: string;
};

/**
 * Reuse a planning snapshot only when the on-disk corpus still has the exact
 * metadata identity captured around that load. The check runs under the
 * caller's write lock; a concurrent structural edit therefore forces a fresh
 * parse rather than letting stale mutable docs overwrite it.
 */
async function loadApplyCorpus(
  wikiDir: string,
  snapshot: CorpusSnapshot,
): Promise<PageDoc[]> {
  if (snapshot.docs && snapshot.corpusFingerprint) {
    const current = await pageCorpusFingerprint(wikiDir);
    if (current === snapshot.corpusFingerprint) return snapshot.docs;
  }
  return loadPageDocs(wikiDir);
}

/** The Category page body at creation: the agent's one-line purpose as the
 *  seed intro. Consolidation regenerates this when membership changes; the
 *  child-Page list is rendered from the forest, never written into the body. */
function categoryBody(purpose: string): string {
  return `${purpose.trim()}\n`;
}

/**
 * Pick a slug free of collisions with an existing page, an earlier creation, or
 * a reserved route word (`drift`, `plan`, …). A reserved or otherwise invalid
 * base is suffixed (`drift` → `drift-2`) rather than rejected, so a Category may
 * carry any title.
 */
function uniqueSlug(title: string, taken: Set<string>): string {
  const base = slugify(title);
  let slug = base;
  let n = 2;
  while (!isValidSlug(slug) || taken.has(slug)) slug = `${base}-${n++}`;
  taken.add(slug);
  return slug;
}

/**
 * Create the Category pages and re-parent their Pages. `sha` is stamped as each
 * new page's `generated_at_sha`; `now` (injected for determinism) as
 * `generated_at`. Returns the created Categories. Idempotency and rebalancing of
 * an *existing* tier are Consolidation's concern (next slice); this is the
 * primitive both the bootstrap seed and a rebalance apply.
 */
export async function applyCategoryPlan(input: {
  wikiDir: string;
  plan: CategoryPlan;
  sha: string;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<{ created: CreatedCategory[] }> {
  // One critical section for the whole tier: this reads the corpus, then writes
  // a Category page per proposal and re-parents every selected Page. A writer
  // interleaving anywhere in that sequence leaves a half-built tier, and the
  // `taken` slug set below is read-modify-write against the same directory.
  return withWikiWrite(input.wikiDir, () => applyCategoryPlanUnlocked(input));
}

/** The raw apply, without the wiki lock. Private: see {@link applyCategoryPlan}. */
async function applyCategoryPlanUnlocked(input: {
  wikiDir: string;
  plan: CategoryPlan;
  sha: string;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<{ created: CreatedCategory[] }> {
  const { wikiDir, plan, sha } = input;
  const now = input.now ?? new Date();
  const docs = await loadApplyCorpus(wikiDir, input);
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const taken = new Set(docs.map((d) => d.slug));

  const created: CreatedCategory[] = [];
  for (const cat of plan.categories) {
    const id = newPageId(now.getTime());
    const slug = uniqueSlug(cat.title, taken);
    const data: Record<string, unknown> = {
      id,
      title: cat.title,
      type: "overview",
      role: "category",
      provenance: "structural",
      generated_at_sha: sha,
      generated_at: now.toISOString(),
      references: [],
    };
    await writePage(slug, joinPage(data, categoryBody(cat.purpose)), { wikiDir });
    created.push({ id, slug, title: cat.title });

    for (const pageId of cat.pageIds) {
      const doc = docById.get(pageId);
      if (!doc) continue; // a page that vanished between plan and apply — skip.
      doc.data.parent = id;
      await writePage(doc.slug, joinPage(doc.data, doc.body), {
        wikiDir,
        overwrite: true,
      });
    }
  }
  return { created };
}

export type RebalanceOutcome = {
  created: CreatedCategory[];
  /** Ids of existing Category pages whose title/intro/membership was refreshed in place. */
  reused: string[];
  /** Ids of existing Category pages deleted (nothing in the new plan claimed them). */
  dissolved: string[];
};

/**
 * Apply a rebalanced plan (ADR-0032, slice 2c): unlike {@link applyCategoryPlan}
 * (create-only, for the fresh seed) this reconciles against an *existing* tier —
 * a matched Category keeps its id and slug (title + intro refreshed in place), an
 * unmatched proposal is created, and an existing Category nothing claimed is
 * dissolved. Every selected Page is re-parented under its Category. `matches[i]` is the
 * existing Category id proposal `i` reuses (or null ⇒ new), from `matchCategories`.
 */
export async function applyRebalance(input: {
  wikiDir: string;
  plan: CategoryPlan;
  matches: (string | null)[];
  dissolved: string[];
  sha: string;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<RebalanceOutcome> {
  // As in {@link applyCategoryPlan}: reconciling an existing tier is a read of
  // the whole corpus followed by many writes, and must not interleave.
  return withWikiWrite(input.wikiDir, () => applyRebalanceUnlocked(input));
}

/** The raw apply, without the wiki lock. Private: see {@link applyRebalance}. */
async function applyRebalanceUnlocked(input: {
  wikiDir: string;
  plan: CategoryPlan;
  matches: (string | null)[];
  dissolved: string[];
  sha: string;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<RebalanceOutcome> {
  const { wikiDir, plan, matches, dissolved, sha } = input;
  const now = input.now ?? new Date();
  const docs = await loadApplyCorpus(wikiDir, input);
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const taken = new Set(docs.map((d) => d.slug));

  const created: CreatedCategory[] = [];
  const reused: string[] = [];
  const oldMembersByCategory = new Map<string, Set<string>>();
  for (const categoryId of dissolved) {
    oldMembersByCategory.set(
      categoryId,
      new Set(
        docs
          .filter((doc) => doc.data.parent === categoryId)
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
      // Reuse in place: same id + slug, refreshed title + membership-driven intro.
      categoryId = existingDoc.id as string;
      existingDoc.data.title = cat.title;
      existingDoc.data.role = "category";
      existingDoc.data.generated_at_sha = sha;
      existingDoc.data.references = [];
      await writePage(existingDoc.slug, joinPage(existingDoc.data, categoryBody(cat.purpose)), {
        wikiDir,
        overwrite: true,
      });
      reused.push(categoryId);
    } else {
      categoryId = newPageId(now.getTime());
      const slug = uniqueSlug(cat.title, taken);
      const data: Record<string, unknown> = {
        id: categoryId,
        title: cat.title,
        type: "overview",
        role: "category",
        provenance: "structural",
        generated_at_sha: sha,
        generated_at: now.toISOString(),
        references: [],
      };
      await writePage(slug, joinPage(data, categoryBody(cat.purpose)), { wikiDir });
      created.push({ id: categoryId, slug, title: cat.title });
    }
    finalCategoryIds[i] = categoryId;

    for (const pageId of cat.pageIds) {
      const doc = docById.get(pageId);
      if (!doc) continue;
      doc.data.parent = categoryId;
      await writePage(doc.slug, joinPage(doc.data, doc.body), { wikiDir, overwrite: true });
    }
  }

  // Dissolve Categories no proposal claimed. Their Pages were re-parented above.
  const removed: string[] = [];
  for (const id of dissolved) {
    const doc = docById.get(id);
    if (!doc) continue;
    const previousMembers = oldMembersByCategory.get(id) ?? new Set<string>();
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
    for (const candidate of docs) {
      const changed = successor
        ? rewriteCrossLinkId(candidate.body, id, successor)
        : unwrapCrossLinkId(candidate.body, id);
      const count = "rewritten" in changed ? changed.rewritten : changed.removed;
      if (count === 0) continue;
      candidate.body = changed.body;
      await writePage(candidate.slug, joinPage(candidate.data, candidate.body), {
        wikiDir,
        overwrite: true,
      });
    }
    await unlink(doc.path);
    removed.push(id);
  }

  return { created, reused, dissolved: removed };
}
