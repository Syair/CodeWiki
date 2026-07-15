/**
 * The Category tier orchestration seam (ADR-0032): read the current Area roots,
 * decide whether to categorize, roll them up with an Agent, and write the tier.
 * One entry point so both callers share it — the post-approval bootstrap hook
 * (seed the tier once Round-1 Area overviews exist on disk) and Consolidation
 * (rebalance). Owned by Consolidation, gated at approval like every structural
 * change.
 */

import type { Agent } from "@/lib/agents";
import { loadPageDocs } from "@/lib/wiki/wiki-pages";
import { roleOf, type PageType, type Role } from "@/lib/wiki/schema";
import {
  shouldCategorize,
  DEFAULT_TARGET_ROOT_COUNT,
  type AreaSummary,
} from "@/lib/wiki/categories";
import { rollUpCategories } from "@/lib/wiki/category-rollup";
import {
  applyCategoryPlan,
  applyRebalance,
  type CreatedCategory,
} from "@/lib/wiki/category-write";
import { matchCategories } from "@/lib/wiki/categories-rebalance";

export type CategorizeResult =
  | { ok: true; status: "skipped-small"; areaCount: number }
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

type LoadedDoc = { id: string | null; data: Record<string, unknown> };

function isArea(doc: LoadedDoc): boolean {
  if (!doc.id) return false;
  const role = roleOf({
    type: doc.data.type as PageType,
    role: doc.data.role as Role | undefined,
  });
  if (role !== "area") return false;
  const refs = doc.data.references;
  return Array.isArray(refs) && refs.length > 0;
}

function isCategory(doc: LoadedDoc): boolean {
  return (
    !!doc.id &&
    roleOf({ type: doc.data.type as PageType, role: doc.data.role as Role | undefined }) ===
      "category"
  );
}

/** An Area *root* eligible for the seed pass: a role-area page at root (not yet
 *  filed) carrying a community set — a bare, reference-less overview is left alone. */
function isAreaRoot(doc: LoadedDoc): boolean {
  return isArea(doc) && !doc.data.parent;
}

/**
 * Seed or extend the Category tier over the current Area roots. Below the size
 * gate it is a no-op (Areas read fine flat). Otherwise an Agent groups the Areas
 * by meaning and the plan is written. `sha` stamps the new pages'
 * `generated_at_sha`; `now` is injected for deterministic ids in tests.
 *
 * This targets un-filed Area roots — the fresh-bootstrap seed. Rebalancing an
 * *existing* tier (splits/merges, id-preserving re-match) is Consolidation's
 * follow-on and layers on top of this same rollup+apply.
 */
export async function categorizeAreas(input: {
  wikiDir: string;
  agent: Agent;
  sha: string;
  targetRootCount?: number;
  band?: { min: number; max: number };
  maxAttempts?: number;
  cwd?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  now?: Date;
}): Promise<CategorizeResult> {
  const target = input.targetRootCount ?? DEFAULT_TARGET_ROOT_COUNT;
  const docs = await loadPageDocs(input.wikiDir);
  const areas: AreaSummary[] = docs.filter(isAreaRoot).map((d) => ({
    id: d.id as string,
    title: String(d.data.title ?? d.slug),
    purpose: firstLine(d.body),
  }));

  if (!shouldCategorize(areas.length, target)) {
    return { ok: true, status: "skipped-small", areaCount: areas.length };
  }

  const rolled = await rollUpCategories({
    areas,
    agent: input.agent,
    band: input.band,
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!rolled.ok) return { ok: false, error: rolled.error };

  const { created } = await applyCategoryPlan({
    wikiDir: input.wikiDir,
    plan: rolled.plan,
    sha: input.sha,
    now: input.now,
  });
  return { ok: true, status: "applied", created };
}

export type RebalanceResult =
  | { ok: true; status: "skipped-small"; areaCount: number }
  | {
      ok: true;
      status: "applied";
      created: CreatedCategory[];
      reused: string[];
      dissolved: string[];
    }
  | { ok: false; error: string };

/**
 * Rebalance the Category tier over **all** current Areas (ADR-0032, slice 2c) —
 * the maintenance path Consolidation runs when the Area set has changed, and the
 * general entry point for migrating an already-categorized wiki. The rollup runs
 * over every Area (filed and unfiled); the fresh grouping is matched to the
 * existing Category pages by Area-membership overlap so persisting Categories
 * keep their id (title + intro refreshed in place), new groupings are created,
 * and Categories nothing claims are dissolved. On a wiki with no Categories yet
 * this reduces to the seed pass — so it is the single call to categorize an
 * existing `.codewiki/`.
 */
export async function rebalanceCategories(input: {
  wikiDir: string;
  agent: Agent;
  sha: string;
  targetRootCount?: number;
  band?: { min: number; max: number };
  maxAttempts?: number;
  cwd?: string;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  now?: Date;
}): Promise<RebalanceResult> {
  const target = input.targetRootCount ?? DEFAULT_TARGET_ROOT_COUNT;
  const docs = await loadPageDocs(input.wikiDir);
  const areaDocs = docs.filter(isArea);
  const areas: AreaSummary[] = areaDocs.map((d) => ({
    id: d.id as string,
    title: String(d.data.title ?? d.slug),
    purpose: firstLine(d.body),
  }));

  if (!shouldCategorize(areas.length, target)) {
    return { ok: true, status: "skipped-small", areaCount: areas.length };
  }

  const rolled = await rollUpCategories({
    areas,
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
    areaIds: areaDocs.filter((a) => a.data.parent === c.id).map((a) => a.id as string),
  }));
  const { matches, dissolved } = matchCategories(
    existing,
    rolled.plan.categories.map((c) => ({ areaIds: c.areaIds })),
  );

  const outcome = await applyRebalance({
    wikiDir: input.wikiDir,
    plan: rolled.plan,
    matches,
    dissolved,
    sha: input.sha,
    now: input.now,
  });
  return { ok: true, status: "applied", ...outcome };
}
