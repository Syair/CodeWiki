/**
 * One ranked list of Features, State charts and Pages, by one rule (COD-259).
 *
 * The three kinds come from backends whose scores cannot be compared: Page
 * titles were ranked by a match level, prose by token rarity, and the map
 * search did not rank at all. None of those scores is used here. Each
 * candidate brings the same fields as plain text, and its match signals are
 * computed again from them with one tokenizer:
 *
 * - `title`: the Feature's name, the chart's task, the Page's title;
 * - `alias`: authored aliases. No kind holds any yet (the Feature map schema
 *   has no field for them), so the field is empty for all of them;
 * - `primary`: a Feature's user goal and boundary; a chart's states and its
 *   transitions' events, guards and effects; a Page's purpose and sections;
 * - `body`: what else is visible: a Feature's non-goals, a chart's actor, a
 *   Page's cited code and the prose passages the body search found.
 *
 * A field a candidate does not have is empty: it adds nothing and costs
 * nothing, and no kind gets a bonus. The order is, each step breaking the
 * previous one's ties:
 *
 * 1. query-term coverage: how many distinct query terms the candidate holds;
 * 2. a complete match: the title, or an alias, is the query;
 * 3. title-term coverage, over the title and the aliases;
 * 4. primary-text coverage;
 * 5. hit proximity: how many query terms one part holds together, then the
 *    fewest words they span there;
 * 6. the candidate's identity, so equal signals always come out in one order:
 *    the entity's own id first, never its kind, so a tie favours no kind.
 *
 * A term hits a word of a part when the word contains it, case folded, so
 * "sign" finds "signing" and a run of CJK text still matches inside.
 *
 * Every kind has its own recall budget: each is cut to its best candidates by
 * the same rule before the kinds are merged, ranked and cut, so one backend's
 * many weak hits cannot fill the list. Candidates are deduplicated by identity
 * first. No Agent is involved.
 *
 * Free of Node imports: the palette ranks on every keystroke.
 */

import { foldCase } from "@/lib/util/text-fold";

export type CandidateKind = "feature" | "state-chart" | "page";
export type CandidateField = "title" | "alias" | "primary" | "body";

/** One piece of a candidate's text, and where a hit on it leads. */
export type CandidatePart<Target> = { field: CandidateField; text: string; target: Target };

export type SearchCandidate<Target, Data = unknown> = {
  kind: CandidateKind;
  /** Stable across requests: a Feature id, a chart's owner Page id and chart id, a Page id. */
  identity: string;
  title: string;
  parts: readonly CandidatePart<Target>[];
  /** What the list shows about it; never read by the rule. */
  data: Data;
};

export type MatchSignals = {
  coverage: number;
  completeMatch: boolean;
  titleCoverage: number;
  primaryCoverage: number;
  /** How many query terms the best part holds together. */
  togetherCount: number;
  /** The fewest words those terms span in that part; 0 for one term. */
  togetherSpan: number;
};

export type RankedCandidate<Target, Data = unknown> = {
  candidate: SearchCandidate<Target, Data>;
  signals: MatchSignals;
  /** The part a hit leads to: the one holding the most terms together, the earliest field first. */
  best: CandidatePart<Target>;
};

export type RankBudget = { recall: Readonly<Record<CandidateKind, number>>; limit: number };

const WORD = /[^\p{L}\p{N}]+/u;
const FIELD_ORDER: Record<CandidateField, number> = { title: 0, alias: 1, primary: 2, body: 3 };

/** The words of a text, case folded: the one tokenizer for the query and every field. */
export function searchWords(text: string): string[] {
  return foldCase(text).split(WORD).filter(Boolean);
}

/** The distinct terms of a query, in the order typed. */
export function queryTerms(query: string): string[] {
  return [...new Set(searchWords(query))];
}

/**
 * The terms a candidate must hold to be listed at all: every one for a query
 * of one or two terms, all but one for a longer query.
 */
export function requiredCoverage(terms: readonly string[]): number {
  return terms.length <= 2 ? terms.length : terms.length - 1;
}

type PartMatch = { held: number; span: number };

/** The query terms a part holds, and the fewest words a window holding all of them spans. */
function matchPart(words: readonly string[], terms: readonly string[]): PartMatch & { which: Set<number> } {
  const hits: { at: number; term: number }[] = [];
  words.forEach((word, at) => terms.forEach((term, index) => word.includes(term) && hits.push({ at, term: index })));
  const which = new Set(hits.map((hit) => hit.term));
  if (which.size <= 1) return { held: which.size, span: 0, which };
  // The smallest window over the hits that still holds every term found.
  let span = Infinity;
  const inWindow = new Map<number, number>();
  let start = 0;
  for (let end = 0; end < hits.length; end++) {
    inWindow.set(hits[end]!.term, (inWindow.get(hits[end]!.term) ?? 0) + 1);
    while (inWindow.size === which.size) {
      span = Math.min(span, hits[end]!.at - hits[start]!.at);
      const left = hits[start]!.term;
      const count = inWindow.get(left)! - 1;
      if (count === 0) inWindow.delete(left);
      else inWindow.set(left, count);
      start++;
    }
  }
  return { held: which.size, span, which };
}

/** The candidate's signals for `terms`, and the part a hit on it leads to; null when it holds no term. */
export function matchCandidate<Target, Data>(
  candidate: SearchCandidate<Target, Data>,
  terms: readonly string[],
): RankedCandidate<Target, Data> | null {
  const all = new Set<number>();
  const inTitle = new Set<number>();
  const inPrimary = new Set<number>();
  let best: { part: CandidatePart<Target>; match: PartMatch } | null = null;
  const joined = terms.join(" ");
  let completeMatch = false;

  for (const part of candidate.parts) {
    const words = searchWords(part.text);
    if (words.length === 0) continue;
    if ((part.field === "title" || part.field === "alias") && words.join(" ") === joined) completeMatch = true;
    const match = matchPart(words, terms);
    if (match.held === 0) continue;
    for (const term of match.which) {
      all.add(term);
      if (part.field === "title" || part.field === "alias") inTitle.add(term);
      if (part.field === "primary") inPrimary.add(term);
    }
    // Parts come in field order, so on a tie the earlier field keeps the lead.
    if (
      !best ||
      match.held > best.match.held ||
      (match.held === best.match.held &&
        (match.span < best.match.span ||
          (match.span === best.match.span && FIELD_ORDER[part.field] < FIELD_ORDER[best.part.field])))
    ) {
      best = { part, match };
    }
  }
  if (!best) return null;
  return {
    candidate,
    best: best.part,
    signals: {
      coverage: all.size,
      completeMatch,
      titleCoverage: inTitle.size,
      primaryCoverage: inPrimary.size,
      togetherCount: best.match.held,
      togetherSpan: best.match.span,
    },
  };
}

/** An identity without its kind: what a tie is broken by first. */
function tieKey(identity: string): string {
  return identity.slice(identity.indexOf(":") + 1);
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The rule: negative when `a` ranks above `b`. */
export function compareRanked(a: RankedCandidate<unknown>, b: RankedCandidate<unknown>): number {
  const x = a.signals;
  const y = b.signals;
  return (
    y.coverage - x.coverage ||
    Number(y.completeMatch) - Number(x.completeMatch) ||
    y.titleCoverage - x.titleCoverage ||
    y.primaryCoverage - x.primaryCoverage ||
    y.togetherCount - x.togetherCount ||
    x.togetherSpan - y.togetherSpan ||
    byString(tieKey(a.candidate.identity), tieKey(b.candidate.identity)) ||
    byString(a.candidate.identity, b.candidate.identity)
  );
}

/**
 * Rank every kind's candidates in one list: deduplicate by identity, cut each
 * kind to its recall budget by the rule, then rank the rest together and cut
 * the list. A candidate below the required coverage is not listed.
 */
export function rankCandidates<Target, Data>(
  candidates: readonly SearchCandidate<Target, Data>[],
  query: string,
  budget: RankBudget,
): RankedCandidate<Target, Data>[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  const required = requiredCoverage(terms);

  // The first candidate of an identity wins: a caller merges what it knows into one.
  const unique = new Map<string, SearchCandidate<Target, Data>>();
  for (const candidate of candidates) if (!unique.has(candidate.identity)) unique.set(candidate.identity, candidate);

  const byKind = new Map<CandidateKind, RankedCandidate<Target, Data>[]>();
  for (const candidate of unique.values()) {
    const ranked = matchCandidate(candidate, terms);
    if (!ranked || ranked.signals.coverage < required) continue;
    byKind.set(candidate.kind, [...(byKind.get(candidate.kind) ?? []), ranked]);
  }
  const recalled = [...byKind].flatMap(([kind, ranked]) => ranked.sort(compareRanked).slice(0, budget.recall[kind]));
  return recalled.sort(compareRanked).slice(0, budget.limit);
}
