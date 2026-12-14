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

// Metadata survives keystrokes. A new list of parts (e.g. on a prose
// match) gets its own index, released with the list when the query changes.
type TokenizedPart = { text: string; words: string[]; phrase: string };
type Parts = readonly CandidatePart<unknown>[];
type SearchText = { parts: TokenizedPart[]; full: string };
const textByParts = new WeakMap<Parts, SearchText>();

function searchText(parts: Parts): SearchText {
  const hit = textByParts.get(parts);
  // Targets and fields are read live. Only the ordered text is cached.
  if (hit && hit.parts.length === parts.length && parts.every((p, i) => p.text === hit.parts[i]!.text)) return hit;
  const tokens = parts.map(({ text }) => {
    const words = searchWords(text);
    return { text, words, phrase: words.join(" ") };
  });
  const result = { parts: tokens, full: tokens.map((part) => part.phrase).join(" ") };
  textByParts.set(parts, result);
  return result;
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

/** The fewest words a window holding all the matched terms spans. */
function matchSpan(words: readonly string[], terms: readonly string[], held: number): number {
  if (held === 1) return 0;
  // For a window ending at this word the latest possible start is the
  // earliest of the last occurrences. Several terms can hit the same word.
  const last = new Array<number>(terms.length).fill(-1);
  let seen = 0;
  let span = Infinity;
  for (let end = 0; end < words.length; end++) {
    let start = end;
    for (let i = 0; i < terms.length; i++) {
      if (words[end]!.includes(terms[i]!)) {
        if (last[i] === -1) seen++;
        last[i] = end;
      }
      if (last[i]! >= 0) start = Math.min(start, last[i]!);
    }
    if (seen === held) span = Math.min(span, end - start);
    if (span === 0) return 0;
  }
  return span;
}

/** The candidate's signals for `terms`, and the part a hit on it leads to; null when it holds no term. */
export function matchCandidate<Target, Data>(
  candidate: SearchCandidate<Target, Data>,
  terms: readonly string[],
): RankedCandidate<Target, Data> | null {
  return score(candidate, searchText(candidate.parts), terms, 1);
}

function score<Target, Data>(
  candidate: SearchCandidate<Target, Data>,
  text: SearchText,
  terms: readonly string[],
  required: number,
): RankedCandidate<Target, Data> | null {
  // Rule out a miss with one substring search per term before collecting
  // signals for individual fields. Spaces separate both words and parts.
  let missing = 0;
  for (const term of terms) {
    if (!text.full.includes(term) && ++missing > terms.length - required) return null;
  }
  const all = new Set<number>();
  const inTitle = new Set<number>();
  const inPrimary = new Set<number>();
  let best: CandidatePart<Target> | null = null;
  let togetherCount = 0;
  let togetherSpan = 0;
  const joined = terms.join(" ");
  let completeMatch = false;

  for (let index = 0; index < candidate.parts.length; index++) {
    const part = candidate.parts[index]!;
    const { words, phrase } = text.parts[index]!;
    if (words.length === 0) continue;
    const title = part.field === "title" || part.field === "alias";
    if (title && phrase === joined) completeMatch = true;
    // Terms contain no word separators, so a substring of the joined
    // phrase must occur inside a word. Only a competitive multi-term
    // part needs the word positions for a proximity window.
    let held = 0;
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i]!;
      if (!phrase.includes(term) || term.includes(" ")) continue;
      held++;
      all.add(i);
      if (title) inTitle.add(i);
      if (part.field === "primary") inPrimary.add(i);
    }
    if (held === 0 || held < togetherCount) continue;
    if (best && held === togetherCount && togetherSpan === 0 && FIELD_ORDER[part.field] >= FIELD_ORDER[best.field]) continue;
    const span = matchSpan(words, terms, held);
    // Parts come in field order, so on a tie the earlier field keeps the lead.
    if (
      !best ||
      held > togetherCount ||
      span < togetherSpan ||
      (span === togetherSpan && FIELD_ORDER[part.field] < FIELD_ORDER[best.field])
    ) {
      best = part;
      togetherCount = held;
      togetherSpan = span;
    }
  }
  if (!best) return null;
  return {
    candidate,
    best,
    signals: {
      coverage: all.size,
      completeMatch,
      titleCoverage: inTitle.size,
      primaryCoverage: inPrimary.size,
      togetherCount,
      togetherSpan,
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
  return prepareRanking(candidates)(terms, budget);
}

/**
 * Rank successive queries over one immutable set of candidates. Keep every
 * match before the per-kind and overall cuts: a result below either cut on
 * "s" may be the strongest hit on "sign".
 */
export function prepareRanking<Target, Data>(candidates: readonly SearchCandidate<Target, Data>[]) {
  // The first candidate of an identity wins: a caller merges what it knows into one.
  const unique = new Map<string, SearchCandidate<Target, Data>>();
  for (const candidate of candidates) if (!unique.has(candidate.identity)) unique.set(candidate.identity, candidate);
  const all = [...unique.values()].map((candidate) => ({ candidate, text: searchText(candidate.parts) }));
  let previous: { terms: string[]; matches: typeof all } = { terms: [], matches: [] };

  return (terms: readonly string[], budget: RankBudget): RankedCandidate<Target, Data>[] => {
    if (terms.length === 0) return [];
    // Extending the same distinct terms can only remove hits. A term-count
    // change can also relax required coverage, so start over in that case.
    const narrower = terms.length === previous.terms.length &&
      terms.every((term, i) => term.startsWith(previous.terms[i]!));
    const required = requiredCoverage(terms);
    const matches: typeof all = [];
    const byKind = new Map<CandidateKind, RankedCandidate<Target, Data>[]>();
    for (const item of narrower ? previous.matches : all) {
      const { candidate, text } = item;
      const ranked = score(candidate, text, terms, required);
      if (!ranked || ranked.signals.coverage < required) continue;
      matches.push(item);
      const group = byKind.get(candidate.kind);
      if (group) group.push(ranked);
      else byKind.set(candidate.kind, [ranked]);
    }
    previous = { terms: [...terms], matches };
    const recalled = [...byKind].flatMap(([kind, ranked]) => ranked.sort(compareRanked).slice(0, budget.recall[kind]));
    return recalled.sort(compareRanked).slice(0, budget.limit);
  };
}
