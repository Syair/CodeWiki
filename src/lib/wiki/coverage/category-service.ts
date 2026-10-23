/**
 * The Category tier orchestration seam (ADR-0032): read the current top-level Pages,
 * decide whether to categorize, roll them up with an Agent, and write the tier.
 * One entry point so both callers share it — the post-approval bootstrap hook
 * (seed the tier once Round-1 Area overviews exist on disk) and Consolidation
 * (rebalance). Owned by Consolidation, gated at approval like every structural
 * change.
 */

import type { Agent } from "@/lib/agents/agent";
import { loadPageDocs, type PageDoc } from "@/lib/wiki/page/wiki-pages";
import { pageCorpusFingerprint } from "@/lib/wiki/search/search-index";
import { roleOf, type PageType, type Role } from "@/lib/wiki/page/schema";
import {
  shouldCategorize,
  DEFAULT_TARGET_ROOT_COUNT,
  type CategorizationPageSummary,
} from "./categories";
import { rollUpCategories } from "./category-rollup";
import {
  applyCategoryPlan,
  applyRebalance,
  type CreatedCategory,
} from "./category-write";
import { matchCategories } from "./categories-rebalance";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";
import { writeRoutingMap } from "@/lib/wiki/page/routing-map";
import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";

export type CategorizeResult =
  | { ok: true; status: "skipped-small"; pageCount: number }
  | { ok: true; status: "applied"; created: CreatedCategory[] }
  | { ok: false; error: string };

/** First non-empty prose line of a body, stripped of heading/quote marks and
 *  capped — the one-line purpose the rollup groups on when frontmatter has none. */
function firstLine(body: string, cap = 160): string {
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^[#>\s-]+/, "").trim();
    if (line) return line.length > cap ? `${line.slice(0, cap - 1)}…` : line;
  }
  return "";
}

type LoadedDoc = {
  id: string | null;
  slug: string;
  data: Record<string, unknown>;
  body: string;
};

/**
 * Keep the planning snapshot reusable by the write phase when the corpus did
 * not change while the agent was thinking. A metadata bracket makes that
 * reuse safe: category-write verifies the same fingerprint under its lock and
 * falls back to a fresh parse if another writer landed in the meantime.
 */
async function loadPlanningCorpus(wikiDir: string): Promise<{
  docs: PageDoc[];
  corpusFingerprint?: string;
}> {
  const before = await pageCorpusFingerprint(wikiDir);
  const docs = await loadPageDocs(wikiDir);
  const after = await pageCorpusFingerprint(wikiDir);
  return {
    docs,
    ...(before === after ? { corpusFingerprint: after } : {}),
  };
}

function docRole(doc: LoadedDoc): Role {
  return roleOf({
    type: doc.data.type as PageType,
    role: doc.data.role as Role | undefined,
  });
}

function isCategory(doc: LoadedDoc): boolean {
  return !!doc.id && docRole(doc) === "category";
}

/** Every Page that belongs directly in the Category tier: an unfiled root, or a
 * Page already filed directly under a Category. Nested content stays nested. */
function categorizationPages(docs: LoadedDoc[]): CategorizationPageSummary[] {
  const categoryIds = new Set(docs.filter(isCategory).map((doc) => doc.id as string));
  return docs
    .filter((doc) => {
      if (!doc.id || isCategory(doc)) return false;
      const parent = typeof doc.data.parent === "string" ? doc.data.parent : null;
      return parent === null || categoryIds.has(parent);
    })
    .map((doc) => ({
      id: doc.id as string,
      title: String(doc.data.title ?? doc.slug),
      purpose: firstLine(doc.body),
      role: docRole(doc) as Exclude<Role, "category">,
    }));
}

/**
 * Seed or extend the Category tier over the current top-level Pages. Below the size
 * gate it is a no-op (a small root list reads fine flat). Otherwise an Agent groups the Pages
 * by meaning and the plan is written. Publication stamps each new page's
 * Freshness anchor; `now` is injected for deterministic ids in tests.
 *
 * This targets every unfiled root plus existing direct Category children. Rebalancing an
 * *existing* tier (splits/merges, id-preserving re-match) is Consolidation's
 * follow-on and layers on top of this same rollup+apply.
 */
export async function categorizeTopLevelPages(input: {
  wikiDir: string;
  agent: Agent;
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  targetRootCount?: number;
  band?: { min: number; max: number };
  maxAttempts?: number;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  now?: Date;
}): Promise<CategorizeResult> {
  const target = input.targetRootCount ?? DEFAULT_TARGET_ROOT_COUNT;
  const corpus = await loadPlanningCorpus(input.wikiDir);
  const docs = corpus.docs;
  const pages = categorizationPages(docs);

  if (!shouldCategorize(pages.length, target)) {
    return { ok: true, status: "skipped-small", pageCount: pages.length };
  }

  const rolled = await rollUpCategories({
    pages,
    agent: input.agent,
    band: input.band,
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!rolled.ok) return { ok: false, error: rolled.error };

  const { created } = await withWikiWrite(input.wikiDir, async () => {
    const applied = await applyCategoryPlan({
      wikiDir: input.wikiDir,
      plan: rolled.plan,
      cwd: input.cwd,
      authority: input.authority,
      git: input.git,
      now: input.now,
      docs,
      corpusFingerprint: corpus.corpusFingerprint,
    });
    if (applied.created.length > 0) await writeRoutingMap(input.wikiDir);
    return applied;
  });
  return { ok: true, status: "applied", created };
}

export type RebalanceResult =
  | { ok: true; status: "skipped-small"; pageCount: number }
  | {
      ok: true;
      status: "applied";
      created: CreatedCategory[];
      reused: string[];
      dissolved: string[];
    }
  | { ok: false; error: string };

/**
 * Rebalance the Category tier over **all** current top-level Pages —
 * the maintenance path Consolidation runs when the top-level set has changed, and the
 * general entry point for migrating an already-categorized wiki. The rollup runs
 * over every root and direct Category child; the fresh grouping is matched to the
 * existing Category pages by Page-membership overlap so persisting Categories
 * keep their id (title + intro refreshed in place), new groupings are created,
 * and Categories nothing claims are dissolved. On a wiki with no Categories yet
 * this reduces to the seed pass — so it is the single call to categorize an
 * existing `.codewiki/`.
 */
export async function rebalanceCategories(input: {
  wikiDir: string;
  agent: Agent;
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  /** Who the pass acts for: whether its writes may persist detected policy (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  targetRootCount?: number;
  band?: { min: number; max: number };
  maxAttempts?: number;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  now?: Date;
}): Promise<RebalanceResult> {
  const target = input.targetRootCount ?? DEFAULT_TARGET_ROOT_COUNT;
  const corpus = await loadPlanningCorpus(input.wikiDir);
  const docs = corpus.docs;
  const pages = categorizationPages(docs);
  const pageIds = new Set(pages.map((page) => page.id));

  const hasCategoryTier = docs.some(isCategory);
  if (!hasCategoryTier && !shouldCategorize(pages.length, target)) {
    return { ok: true, status: "skipped-small", pageCount: pages.length };
  }

  const rolled = await rollUpCategories({
    pages,
    agent: input.agent,
    band: input.band,
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!rolled.ok) return { ok: false, error: rolled.error };

  const existing = docs.filter(isCategory).map((c) => ({
    id: c.id as string,
    pageIds: docs
      .filter((page) => pageIds.has(page.id as string) && page.data.parent === c.id)
      .map((page) => page.id as string),
  }));
  const { matches, dissolved } = matchCategories(
    existing,
    rolled.plan.categories.map((c) => ({ pageIds: c.pageIds })),
  );

  const outcome = await withWikiWrite(input.wikiDir, async () => {
    const applied = await applyRebalance({
      wikiDir: input.wikiDir,
      plan: rolled.plan,
      matches,
      dissolved,
      cwd: input.cwd,
      authority: input.authority,
      git: input.git,
      now: input.now,
      docs,
      corpusFingerprint: corpus.corpusFingerprint,
    });
    if (
      applied.created.length > 0 ||
      applied.reused.length > 0 ||
      applied.dissolved.length > 0
    ) {
      await writeRoutingMap(input.wikiDir);
    }
    return applied;
  });
  return { ok: true, status: "applied", ...outcome };
}
