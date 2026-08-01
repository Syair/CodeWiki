/**
 * Consolidation candidate detection (ADR-0015).
 *
 * Expansion grows leaf pages on demand; left unchecked the forest sprawls.
 * This module cheaply *detects* consolidation candidates from the routing map
 * — it does not apply them. The candidates feed the proposal an agent judges
 * and the user approves (the proposal-gate); applying merges/re-parents is a
 * separate, transactional step.
 *
 * Two cheap signals, both over each page's cited code files:
 *   - **merge**: two pages with high reference Jaccard cover the same code.
 *   - **re-parent**: an orphan or mis-filed content page whose references are a
 *     subset of another page's and therefore belong *under* that page.
 *
 * Pure and deterministic, so it is unit-testable against a fixture map.
 */

import type { RoutingMap, RoutingMapEntry } from "@/lib/wiki/routing-map";
import { roleOf } from "@/lib/wiki/schema";
import { canonicalPageUrl } from "@/lib/wiki/page-url";

type WithRefs = { entry: RoutingMapEntry; refs: Set<string> };

function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Fraction of `child`'s refs contained in `parent` — "is child a subset?". */
function subsetScore(child: Set<string>, parent: Set<string>): number {
  if (child.size === 0) return 0;
  let inter = 0;
  for (const x of child) if (parent.has(x)) inter++;
  return inter / child.size;
}

function sharedRefs(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => b.has(x)).sort();
}

export type MergeCandidate = {
  /** Page id that survives the merge (the more comprehensive one). */
  keep: string;
  /** Page id dissolved into `keep`. */
  dissolve: string;
  score: number;
  sharedRefs: string[];
};

export type ReparentCandidate = {
  /** Content page id to file under a better parent. */
  page: string;
  /** Existing parent page id, or null when the page is currently a root. */
  currentParent: string | null;
  /** Proposed parent page id. */
  newParent: string;
  /** Reference-subset score against the current parent (0 for a root). */
  currentScore: number;
  score: number;
  /** Proposed score minus the current-parent score. */
  improvement: number;
  /**
   * True when the match is strong enough to pre-select (≥ reparentThreshold).
   * Weaker matches above the suggest floor are still surfaced — ranked, but
   * unchecked — so a near-miss orphan isn't hidden the way the old hard gate
   * hid everything below 0.6.
   */
  confident: boolean;
};

export type ConsolidationProposal = {
  merges: MergeCandidate[];
  reparents: ReparentCandidate[];
};

export type ParentSuggestion = { parent: string; score: number };

/**
 * Pick the best forest parent for a page whose cited code files are `refs`,
 * using the same subset signal the consolidation re-parent uses (ADR-0015):
 * the existing page whose references most contain this page's. Used to auto-
 * file a freshly generated ad-hoc page instead of dropping it at the root.
 *
 * Returns null when nothing clears `threshold` (the page stays a root) or when
 * the page cites no code. `excludeId` keeps a page off its own candidate list
 * on regen.
 */
export function pickParentByReferences(
  map: RoutingMap,
  refs: string[],
  opts: { threshold?: number; excludeId?: string } = {},
): ParentSuggestion | null {
  const threshold = opts.threshold ?? 0.6;
  const child = new Set(refs);
  if (child.size === 0) return null;
  let best: ParentSuggestion | null = null;
  for (const p of map.pages) {
    if (p.id === opts.excludeId || p.references.length === 0) continue;
    const score = subsetScore(child, new Set(p.references));
    // Tie-break on smaller id so the choice is deterministic across rebuilds.
    if (best === null || score > best.score || (score === best.score && p.id < best.parent)) {
      best = { parent: p.id, score };
    }
  }
  return best && best.score >= threshold ? best : null;
}

export type ConsolidateOptions = {
  /** Min reference Jaccard for a merge candidate. */
  mergeThreshold?: number;
  /** Min subset score to *pre-select* (mark confident) a re-parent. */
  reparentThreshold?: number;
  /**
   * Min subset score to *surface* a re-parent at all. Below reparentThreshold
   * it shows ranked but unchecked. Defaults to 0.35 (capped at
   * reparentThreshold), so near-miss orphans appear for manual approval.
   */
  suggestThreshold?: number;
  /**
   * Min subset-score improvement required before moving an already-parented
   * content page. Roots retain the existing suggest-floor behavior.
   */
  reparentImprovementThreshold?: number;
};

/** Default floor for surfacing a (possibly unchecked) re-parent suggestion. */
const DEFAULT_SUGGEST_THRESHOLD = 0.35;
/** Default score improvement required to move a page out of its current parent. */
const DEFAULT_REPARENT_IMPROVEMENT_THRESHOLD = 0.2;

/**
 * Detect merge and re-parent candidates from the routing map. Merges are
 * resolved greedily highest-score-first so no page appears in two merges;
 * pages consumed by a merge are excluded from re-parenting (as both source
 * and target), so the two op sets never contradict each other.
 */
export function proposeConsolidation(
  map: RoutingMap,
  opts: ConsolidateOptions = {},
): ConsolidationProposal {
  const mergeThreshold = opts.mergeThreshold ?? 0.5;
  const reparentThreshold = opts.reparentThreshold ?? 0.6;
  // The suggest floor never exceeds the confident bar, so a "confident" match is
  // always also surfaced.
  const suggestThreshold =
    opts.suggestThreshold ?? Math.min(DEFAULT_SUGGEST_THRESHOLD, reparentThreshold);
  const reparentImprovementThreshold =
    opts.reparentImprovementThreshold ?? DEFAULT_REPARENT_IMPROVEMENT_THRESHOLD;

  const withRefs: WithRefs[] = map.pages
    .filter((p) => p.references.length > 0)
    .map((p) => ({ entry: p, refs: new Set(p.references) }));

  // --- merge candidates ---------------------------------------------------
  type Pair = { a: WithRefs; b: WithRefs; score: number };
  const pairs: Pair[] = [];
  for (let i = 0; i < withRefs.length; i++) {
    for (let j = i + 1; j < withRefs.length; j++) {
      const score = jaccard(withRefs[i].refs, withRefs[j].refs);
      if (score >= mergeThreshold) pairs.push({ a: withRefs[i], b: withRefs[j], score });
    }
  }
  pairs.sort((p, q) => q.score - p.score || p.a.entry.slug.localeCompare(q.a.entry.slug));

  const consumed = new Set<string>();
  const merges: MergeCandidate[] = [];
  for (const { a, b, score } of pairs) {
    if (consumed.has(a.entry.id) || consumed.has(b.entry.id)) continue;
    // Keep the more comprehensive page (more references); ties → smaller id.
    const keepA =
      a.refs.size > b.refs.size ||
      (a.refs.size === b.refs.size && a.entry.id <= b.entry.id);
    const keep = keepA ? a : b;
    const dissolve = keepA ? b : a;
    consumed.add(keep.entry.id);
    consumed.add(dissolve.entry.id);
    merges.push({
      keep: keep.entry.id,
      dissolve: dissolve.entry.id,
      score,
      sharedRefs: sharedRefs(a.refs, b.refs),
    });
  }

  // --- re-parent candidates ----------------------------------------------
  // Only content pages are eligible. Category membership is an intentional
  // semantic shelf owned by category rebalance, so a direct Category child is
  // not moved by this reference-overlap heuristic. Area pages themselves are
  // also excluded; Refresh Areas owns Area jurisdiction.
  const byId = new Map(map.pages.map((p) => [p.id, p]));
  const movablePages = withRefs.filter(
    (r) =>
      roleOf(r.entry) === "content" &&
      (r.entry.parent === null || roleOf(byId.get(r.entry.parent) ?? r.entry) !== "category") &&
      !consumed.has(r.entry.id),
  );
  const candidates: ReparentCandidate[] = [];
  for (const page of movablePages) {
    const currentParentEntry = page.entry.parent ? byId.get(page.entry.parent) : undefined;
    const currentScore = currentParentEntry
      ? subsetScore(page.refs, new Set(currentParentEntry.references))
      : 0;
    const isAlreadyParented = page.entry.parent !== null;
    let best: { id: string; score: number } | null = null;
    for (const other of withRefs) {
      if (
        other.entry.id === page.entry.id ||
        consumed.has(other.entry.id) ||
        roleOf(other.entry) === "category"
      ) {
        continue;
      }
      const score = subsetScore(page.refs, other.refs);
      if (
        best === null ||
        score > best.score ||
        (score === best.score && other.entry.id < best.id)
      ) {
        best = { id: other.entry.id, score };
      }
    }
    const improvement = best ? best.score - currentScore : 0;
    const clearsMoveMargin =
      !isAlreadyParented || improvement >= reparentImprovementThreshold;
    if (
      best &&
      best.id !== page.entry.parent &&
      best.score >= suggestThreshold &&
      clearsMoveMargin
    ) {
      candidates.push({
        page: page.entry.id,
        currentParent: page.entry.parent,
        newParent: best.id,
        currentScore,
        score: best.score,
        improvement,
        confident: best.score >= reparentThreshold,
      });
    }
  }
  // Rank strongest-first so the review list reads top-down; id break keeps it
  // deterministic across rebuilds.
  candidates.sort((a, b) => b.score - a.score || a.page.localeCompare(b.page));

  // Emit only cycle-free re-parents. A page may already own a subtree, and its
  // best subset-match can be one of its descendants — or two pages can each
  // match the other. Applied sequentially, the second such edge trips
  // applyReparent's cycle guard and surfaces as a failed op. We pre-empt that
  // here: accept edges strongest-first, skipping any that would close a cycle
  // against the accumulated graph (existing parents + edges already accepted).
  // Mirrors applyReparent's guard, so an approved re-parent never hits it. A
  // dropped page stays in place and may be re-proposed next round once the
  // forest has settled.
  const parentOf = new Map<string, string | null>(map.pages.map((p) => [p.id, p.parent]));
  const wouldCycle = (page: string, newParent: string): boolean => {
    let cur: string | null = newParent;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      if (cur === page) return true;
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return false;
  };
  const reparents: ReparentCandidate[] = [];
  for (const c of candidates) {
    if (c.page === c.newParent || wouldCycle(c.page, c.newParent)) continue;
    parentOf.set(c.page, c.newParent);
    reparents.push(c);
  }

  return { merges, reparents };
}

// --- accumulation status + UI enrichment (ADR-0015) -----------------------

export type ConsolidationStatus = {
  /** True when enough has piled up to prompt a consolidation on open. */
  due: boolean;
  /** Current total page count. */
  currentCount: number;
  /** Page count at last consolidation, or null if never run. */
  baseline: number | null;
  /** Pages added since the baseline (current − baseline, floored at 0). */
  sinceCount: number;
  threshold: number;
};

/**
 * Whether consolidation is "due": pages added since the last consolidation
 * meet the threshold. With no baseline yet, the baseline is treated as 0, so a
 * freshly-generated wiki is due — its first consolidation doubles as the
 * id/parent migration (ADR-0013).
 */
export function consolidationStatus(
  map: RoutingMap,
  baseline: number | null,
  threshold = 5,
): ConsolidationStatus {
  const currentCount = map.pages.length;
  const sinceCount = Math.max(0, currentCount - (baseline ?? 0));
  return { due: sinceCount >= threshold, currentCount, baseline, sinceCount, threshold };
}

export type PageRef = { id: string; slug: string; title: string; url: string };

function ref(id: string, map: RoutingMap): PageRef | null {
  const e = map.pages.find((p) => p.id === id);
  return e
    ? {
        id: e.id,
        slug: e.slug,
        title: e.title,
        url: canonicalPageUrl(e),
      }
    : null;
}

export type EnrichedMerge = {
  keep: PageRef;
  dissolve: PageRef;
  score: number;
  sharedRefs: string[];
};
export type EnrichedReparent = {
  page: PageRef;
  currentParent: PageRef | null;
  newParent: PageRef;
  currentScore: number;
  score: number;
  improvement: number;
  confident: boolean;
};
export type EnrichedProposal = { merges: EnrichedMerge[]; reparents: EnrichedReparent[] };

/**
 * Resolve a proposal's candidate ids to page refs (title/slug/url) for the
 * review UI. Candidates whose ids no longer resolve are dropped.
 */
export function enrichProposal(
  proposal: ConsolidationProposal,
  map: RoutingMap,
): EnrichedProposal {
  const merges: EnrichedMerge[] = [];
  for (const m of proposal.merges) {
    const keep = ref(m.keep, map);
    const dissolve = ref(m.dissolve, map);
    if (keep && dissolve) {
      merges.push({ keep, dissolve, score: m.score, sharedRefs: m.sharedRefs });
    }
  }
  const reparents: EnrichedReparent[] = [];
  for (const r of proposal.reparents) {
    const page = ref(r.page, map);
    const currentParent = r.currentParent ? ref(r.currentParent, map) : null;
    const newParent = ref(r.newParent, map);
    if (page && newParent)
      reparents.push({
        page,
        currentParent,
        newParent,
        currentScore: r.currentScore,
        score: r.score,
        improvement: r.improvement,
        confident: r.confident,
      });
  }
  return { merges, reparents };
}
