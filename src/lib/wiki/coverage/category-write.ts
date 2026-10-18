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

import { join } from "node:path";
import { joinPage } from "@/lib/drift/frontmatter";
import { loadPageDocs, type PageDoc } from "@/lib/wiki/page/wiki-pages";
import { pageCorpusFingerprint } from "@/lib/wiki/search/search-index";
import { newPageId } from "@/lib/wiki/page/id";
import { slugify } from "@/lib/wiki/page/slug";
import { isValidSlug, listSlugs } from "@/lib/wiki/page/read";
import { deletePage } from "@/lib/wiki/page/write";
import {
  prepareStructural,
  publish,
  StructuralRefusal,
  type PublicationIntent,
} from "@/lib/wiki/publish/publication";
import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";
import type { CategoryPlan } from "./category-rollup";
import {
  rewriteCrossLinkId,
  unwrapCrossLinkId,
} from "@/lib/wiki/links/crosslinks";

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
 *
 * `taken` holds every Page file on disk ({@link takenSlugs}), not just the
 * docs that parsed: a slug is not free because its Page is malformed.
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
 * The slugs a new Category may not take: every Page file on disk, whether or
 * not its frontmatter parses, and every doc of the corpus. `loadPageDocs`
 * skips a Page whose frontmatter fails the schema, so a slug read off the
 * docs alone could name a hand-edited Page, and the create would replace it
 * (Publication refuses that as well, at the write).
 */
async function takenSlugs(wikiDir: string, docs: readonly PageDoc[]): Promise<Set<string>> {
  return new Set([...(await listSlugs(wikiDir)), ...docs.map((doc) => doc.slug)]);
}

/** Who a pass acts for and where it writes: the same for every Page of it. */
type PassTarget = {
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  wikiDir: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  now: Date;
};

/**
 * Rank of the claim a write makes about a Page, strongest first. A pass can
 * touch one Page twice (re-filed under its Category, then a CrossLink to a
 * dissolved Category rebound; or a reused Category whose new intro links to
 * one), and the two edits are one write under the stronger intent, so a link
 * rewrite never downgrades a Category's restamp, nor a move a gated rebind.
 */
const INTENT_STRENGTH: Record<string, number> = {
  "category-create": 2,
  "link-rebind": 1,
  "structural-move": 0,
};

/** Every Page a pass writes, keyed by the doc it edits, in the order first touched. */
type PassWrites = Map<PageDoc, PublicationIntent>;

function recordWrite(writes: PassWrites, doc: PageDoc, intent: PublicationIntent): void {
  const existing = writes.get(doc);
  if (existing && (INTENT_STRENGTH[existing.kind] ?? 0) >= (INTENT_STRENGTH[intent.kind] ?? 0)) {
    return;
  }
  writes.set(doc, intent);
}

/**
 * Judge every Page of a pass, then publish them. One refusal refuses the pass
 * before anything is written: a Category pass is one tier, and publishing the
 * part of it planned ahead of a refused Page (a new Category and its re-filed
 * members ahead of a reused Category that is Checkout behind, say) would leave
 * a half-built tier on disk and persist the trunk the first create detected.
 * A refused write persists nothing (ADR-0059), and for a pass that means none
 * of its Pages. Like every structural change, the pass carries one Freshness
 * anchor ({@link prepareStructural}).
 *
 * Each Page is written once, judged against the bytes the pass read under its
 * lock (`doc.source`, ADR-0059, Monotone capture), so `publish` re-reads the
 * very Page it was judged against. The tier's map rebuild belongs to
 * `category-service`, which does it once for the whole pass, so every write
 * here defers it (ADR-0047).
 */
async function publishPass(
  writes: PassWrites,
  target: PassTarget,
  exclude: ReadonlySet<string> = new Set(),
): Promise<void> {
  const prepared = await prepareStructural(
    [...writes]
      .filter(([doc]) => !exclude.has(doc.slug))
      .map(([doc, intent]) => ({
        slug: doc.slug,
        source: joinPage(doc.data, doc.body),
        intent,
        prior: doc.source,
      })),
    {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      // The pass's own authority, from whoever started it: the web app acts
      // for a person, and `pnpm categorize` only on an interactive terminal
      // (ADR-0059, "Unattended runs and the CLI").
      authority: target.authority,
      git: target.git,
      now: () => target.now,
    },
  );
  if (!prepared.ok) throw new StructuralRefusal(prepared);
  for (const page of prepared.pages) {
    await publish(page, {
      wikiDir: target.wikiDir,
      rebuildRoutingMap: false,
      context: "category write",
    });
  }
}

/**
 * A Category that is not on disk yet. Identity and the Freshness anchor are
 * left off: Publication stamps both from its `category-create` intent. With
 * no bytes on disk it is a create, holding no evidence of its own to protect.
 */
function newCategoryDoc(input: {
  wikiDir: string;
  id: string;
  slug: string;
  title: string;
  purpose: string;
}): PageDoc {
  return {
    id: input.id,
    slug: input.slug,
    path: join(input.wikiDir, `${input.slug}.mdx`),
    data: { title: input.title, type: "overview", references: [] },
    body: categoryBody(input.purpose),
    source: null,
  };
}

/** A Category grouping page's identity — code-owned, never Agent-chosen. */
function categoryIdentity(id: string, purpose: string) {
  return {
    id,
    provenance: "structural" as const,
    parent: null,
    role: "category" as const,
    purpose,
    generatedBy: { agent_id: "codewiki", version: null },
  };
}

/** A Category's write: created, or rewritten in place over the Page on disk. */
function categoryIntent(id: string, purpose: string): PublicationIntent {
  return { kind: "category-create", identity: categoryIdentity(id, purpose) };
}

/** Re-file every Page of `pageIds` still in the corpus under `categoryId`. */
function fileUnder(
  writes: PassWrites,
  docById: ReadonlyMap<string | null, PageDoc>,
  pageIds: readonly string[],
  categoryId: string,
): void {
  for (const pageId of pageIds) {
    const doc = docById.get(pageId);
    if (!doc) continue; // a page that vanished between plan and apply — skip.
    // Nothing it says or cites changes, so the move asserts no evidence and
    // there is nothing new to render.
    doc.data.parent = categoryId;
    recordWrite(writes, doc, { kind: "structural-move" });
  }
}

/**
 * Create the Category pages and re-parent their Pages. Publication stamps each
 * new page's identity and Freshness anchor; `now` is injected for determinism.
 * Returns the created Categories. Idempotency and rebalancing of
 * an *existing* tier are Consolidation's concern (next slice); this is the
 * primitive both the bootstrap seed and a rebalance apply.
 */
export async function applyCategoryPlan(input: {
  wikiDir: string;
  plan: CategoryPlan;
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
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
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<{ created: CreatedCategory[] }> {
  const { wikiDir, plan, cwd } = input;
  const now = input.now ?? new Date();
  const docs = await loadApplyCorpus(wikiDir, input);
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const taken = await takenSlugs(wikiDir, docs);

  const writes: PassWrites = new Map();
  const created: CreatedCategory[] = [];
  for (const cat of plan.categories) {
    const id = newPageId(now.getTime());
    const slug = uniqueSlug(cat.title, taken);
    writes.set(
      newCategoryDoc({ wikiDir, id, slug, title: cat.title, purpose: cat.purpose }),
      categoryIntent(id, cat.purpose),
    );
    created.push({ id, slug, title: cat.title });
    fileUnder(writes, docById, cat.pageIds, id);
  }

  await publishPass(writes, { cwd, wikiDir, authority: input.authority, git: input.git, now });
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
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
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
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  now?: Date;
  docs?: PageDoc[];
  corpusFingerprint?: string;
}): Promise<RebalanceOutcome> {
  const { wikiDir, plan, matches, dissolved, cwd } = input;
  const now = input.now ?? new Date();
  const docs = await loadApplyCorpus(wikiDir, input);
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const taken = await takenSlugs(wikiDir, docs);

  const writes: PassWrites = new Map();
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
      // Reuse in place: same id + slug, refreshed title + membership-driven
      // intro. Created by intent, but over a Category on disk, so it is judged
      // against the Page that stands there: its anchor is restamped (I6), and
      // an Unattended pass may not rewrite it at all (ADR-0059).
      categoryId = existingDoc.id as string;
      existingDoc.data.title = cat.title;
      existingDoc.data.references = [];
      existingDoc.body = categoryBody(cat.purpose);
      writes.set(existingDoc, categoryIntent(categoryId, cat.purpose));
      reused.push(categoryId);
    } else {
      categoryId = newPageId(now.getTime());
      const slug = uniqueSlug(cat.title, taken);
      writes.set(
        newCategoryDoc({ wikiDir, id: categoryId, slug, title: cat.title, purpose: cat.purpose }),
        categoryIntent(categoryId, cat.purpose),
      );
      created.push({ id: categoryId, slug, title: cat.title });
    }
    finalCategoryIds[i] = categoryId;
    fileUnder(writes, docById, cat.pageIds, categoryId);
  }

  // Dissolve Categories no proposal claimed. Their Pages were re-parented above;
  // links into them are rebound here, and they are deleted only once every
  // write has landed.
  const dissolving = dissolved
    .map((id) => docById.get(id))
    .filter((doc): doc is PageDoc => doc !== undefined);
  const dissolvingSlugs = new Set(dissolving.map((doc) => doc.slug));
  for (const doc of dissolving) {
    const id = doc.id as string;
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
      // A Category this pass dissolves is deleted below: rebinding its links
      // would only write a Page about to go.
      if (dissolvingSlugs.has(candidate.slug)) continue;
      const changed = successor
        ? rewriteCrossLinkId(candidate.body, id, successor)
        : unwrapCrossLinkId(candidate.body, id);
      const count = "rewritten" in changed ? changed.rewritten : changed.removed;
      if (count === 0) continue;
      candidate.body = changed.body;
      recordWrite(writes, candidate, { kind: "link-rebind" });
    }
  }

  await publishPass(
    writes,
    { cwd, wikiDir, authority: input.authority, git: input.git, now },
    dissolvingSlugs,
  );

  // Writes before deletes, as every structural change orders them: a pass that
  // stops midway never leaves a link pointing at a Page already gone.
  const removed: string[] = [];
  for (const doc of dissolving) {
    // Not a raw `unlink(doc.path)`: page removal is `deletePage`'s job, and it
    // is the one place the slug is validated before a path is derived from it
    // (ADR-0047). The wiki write lock is re-entrant, so taking it again inside
    // this structural transaction is free, and the routing-map rebuild stays
    // where it was — in the caller, after the whole reconciliation.
    await deletePage(doc.slug, { wikiDir });
    removed.push(doc.id as string);
  }

  return { created, reused, dissolved: removed };
}
