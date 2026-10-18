/**
 * The first EvidencePack retriever (COD-204): lexical candidates from the
 * wiki's own prose, for Ask.
 *
 * Ask answers from Pages, never from source (ADR-0052), so its evidence is
 * Page sections: the prose under one H2, split from the body exactly as
 * `search_wiki` splits it. Each section carries the signals the selector
 * weighs, every one computed here in the open:
 *
 * - `query`: the rarity-weighted share of the question's terms the section's
 *   prose contains. Rarity is inverse document frequency over all sections.
 * - `page`: the same share over the whole Page, title and every section, so
 *   a section of a Page that answers the question outranks a stray mention.
 * - `title`: the same share over the Page title and the section heading.
 * - `symbol`: the share of identifiers the question names (`camelCase`,
 *   `snake_case`, or anything in backticks) that the section mentions or the
 *   Page cites as a symbol Reference. Absent when the question names none.
 * - `proximity`: how far the Page's cited files overlap the files cited by
 *   the best lexical match (Jaccard), its Reference neighborhood.
 * - `test`: the share of the Page's cited files that are tests.
 * - `change`: the share of the Page's cited files in a supplied change set.
 *
 * The retriever returns at most `cap` candidates, ordered by the lexical
 * signals alone. The selector then decides with every weight.
 */

import { createHash } from "node:crypto";
import { proseBlocks, proseSections } from "@/lib/wiki/search/body-search";
import { foldCase } from "@/lib/wiki/render/text-fold";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/page/wiki-pages";
import type { EvidenceCandidate, EvidenceRetrieval, EvidenceSignals } from "./pack";

export const WIKI_LEXICAL_STRATEGY = "wiki-lexical";
/** Candidates the lexical retriever returns before selection. */
export const DEFAULT_WIKI_CANDIDATE_CAP = 48;

/**
 * Words that carry no intent in a code question. Short on purpose: a term
 * that is merely common is already discounted by its document frequency.
 */
const STOP_WORDS = new Set(
  (
    "a an and are as at be by can do does for from has have how if in into is it its of on or " +
    "that the this to was what when where which while who why will with would should could " +
    "there their then than these those they them about any all each does did done not no " +
    "codebase code"
  ).split(" "),
);

/** One section of one Page: the unit of evidence. */
export type WikiSection = {
  slug: string;
  pageId: string | null;
  title: string;
  purpose: string;
  heading: string | null;
  /** 0-based position within the Page, so repeated headings stay distinct. */
  index: number;
  text: string;
  referencePaths: string[];
  referenceSymbols: string[];
  /** The forest parent's Page id, when the Page has one (ADR-0013). */
  parentId: string | null;
  /** Page ids this Page's bound CrossLinks point at, sorted. */
  links: string[];
};

/** Fold and split on anything that is not a letter, digit or underscore. */
function words(text: string): string[] {
  return foldCase(text)
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((word) => word.length > 1);
}

/** {@link words}, stemmed. */
export function lexicalTerms(text: string): string[] {
  return words(text).map(stem);
}

/** A deliberately small plural/verb stemmer: enough to join "invocation(s)". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * A text's content terms in reading order, repeats kept. Stop words go before
 * stemming. Term adjacency is read from this sequence, so two terms are
 * adjacent exactly when nothing but stop words separates them.
 */
export function contentTerms(text: string): string[] {
  return words(text)
    .filter((word) => !STOP_WORDS.has(word))
    .map(stem);
}

/** The question's distinct content terms, in first-occurrence order. */
export function queryTerms(question: string): string[] {
  return [...new Set(contentTerms(question))];
}

/** Identifiers the question names: backticked, camelCase, PascalCase-with-a-hump, or snake_case. */
export function questionIdentifiers(question: string): string[] {
  const out = new Set<string>();
  for (const match of question.matchAll(/`([^`\s]+)`/g)) out.add(match[1]);
  for (const match of question.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
    const word = match[0];
    if (/[a-z][A-Z]/.test(word) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(word)) out.add(word);
  }
  return [...out].sort();
}

function isTestPath(path: string): boolean {
  return /(?:^|[\\/])(?:e2e|__tests__|test|tests)[\\/]|\.(?:test|spec)\.[^./\\]+$/.test(path);
}

/** A Page's prose split into sections under each H2, as `search_wiki` splits it. */
export function pageSections(page: LoadedPage): WikiSection[] {
  if (!page.frontmatter) return [];
  const references = page.frontmatter.references ?? [];
  const referencePaths = [...new Set(references.map((ref) => ref.path))].sort();
  const referenceSymbols = [
    ...new Set(references.flatMap((ref) => (ref.kind === "symbol" ? [ref.symbol] : []))),
  ].sort();
  const { title, purpose } = page.frontmatter;
  const parentId = page.frontmatter.parent ?? null;
  const links = crossLinkIds(page.body ?? "");
  return proseSections(proseBlocks(page.body ?? "")).map((section, index) => ({
    slug: page.slug,
    pageId: page.id,
    title,
    purpose: purpose ?? "",
    heading: section.heading,
    index,
    // Ask's quote check folds this paragraph break to a space, so a quote that
    // spans two paragraphs of the section still verifies.
    text: section.blocks.map((block) => block.text).join("\n\n"),
    referencePaths,
    referenceSymbols,
    parentId,
    links,
  }));
}

/** The target ids of a body's bound `<CrossLink id="…">` tags (ADR-0013). */
export function crossLinkIds(body: string): string[] {
  const ids = new Set<string>();
  for (const tag of body.matchAll(/<CrossLink\b[^>]*?>/g)) {
    const match = /\bid=(?:"([^"]+)"|'([^']+)'|\{\s*["']([^"']+)["']\s*\})/.exec(tag[0]);
    const id = match ? (match[1] ?? match[2] ?? match[3]).trim() : "";
    if (id) ids.add(id);
  }
  return [...ids].sort();
}

export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const left = new Set(a);
  let shared = 0;
  for (const item of new Set(b)) if (left.has(item)) shared += 1;
  return shared / (left.size + new Set(b).size - shared);
}

function weightedCoverage(
  terms: readonly string[],
  idf: ReadonlyMap<string, number>,
  present: ReadonlySet<string>,
): number {
  let total = 0;
  let covered = 0;
  for (const term of terms) {
    const weight = idf.get(term) ?? 0;
    total += weight;
    if (present.has(term)) covered += weight;
  }
  return total > 0 ? covered / total : 0;
}

export function sectionId(section: Pick<WikiSection, "slug" | "index">): string {
  return `wiki:${section.slug}#${section.index}`;
}

/** Code-unit order on section ids, the tie-break every retriever shares. */
export function compareSectionIds(a: WikiSection, b: WikiSection): number {
  const left = sectionId(a);
  const right = sectionId(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

type TermIndex = {
  bodies: ReadonlySet<string>[];
  labels: ReadonlySet<string>[];
  pageTerms: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * Each section's term sets, computed once per section list. Tokenizing the
 * whole wiki dominated a query's cost, and a section list is immutable once
 * loaded, so it is keyed by identity and collected with it.
 */
const termIndexes = new WeakMap<readonly WikiSection[], TermIndex>();

function termIndex(sections: readonly WikiSection[]): TermIndex {
  const hit = termIndexes.get(sections);
  if (hit) return hit;
  const bodies = sections.map((section) => new Set(lexicalTerms(section.text)));
  const labels = sections.map(
    (section) => new Set(lexicalTerms(`${section.title} ${section.heading ?? ""}`)),
  );
  const pageTerms = new Map<string, Set<string>>();
  sections.forEach((section, i) => {
    const terms = pageTerms.get(section.slug) ?? new Set<string>();
    for (const term of bodies[i]) terms.add(term);
    for (const term of labels[i]) terms.add(term);
    pageTerms.set(section.slug, terms);
  });
  const index = { bodies, labels, pageTerms };
  termIndexes.set(sections, index);
  return index;
}

/** One section's lexical relevance to a question, each part in [0, 1]. */
export type LexicalScore = { query: number; page: number; title: number; base: number };

/**
 * The lexical signals of every section for one question, index-aligned with
 * `sections`. Rarity is inverse document frequency over all sections.
 */
export function scoreLexical(sections: readonly WikiSection[], question: string): LexicalScore[] {
  const terms = queryTerms(question);
  const { bodies, labels, pageTerms } = termIndex(sections);
  const idf = new Map<string, number>();
  for (const term of terms) {
    let df = 0;
    for (let i = 0; i < sections.length; i += 1) {
      if (bodies[i].has(term) || labels[i].has(term)) df += 1;
    }
    idf.set(term, Math.log(1 + sections.length / (1 + df)));
  }
  return sections.map((section, i) => {
    const query = weightedCoverage(terms, idf, bodies[i]);
    const title = weightedCoverage(terms, idf, labels[i]);
    const page = weightedCoverage(terms, idf, pageTerms.get(section.slug) ?? new Set());
    return { query, page, title, base: query + title };
  });
}

/** What every candidate built for one question shares. */
export type CandidateContext = {
  identifiers: readonly string[];
  /** The cited files proximity is measured against. */
  anchorPaths: readonly string[];
  changed: ReadonlySet<string>;
  provenance: string;
};

export function candidateContext(
  question: string,
  anchorPaths: readonly string[],
  provenance: string,
  changedPaths: readonly string[] = [],
): CandidateContext {
  return {
    identifiers: questionIdentifiers(question),
    anchorPaths,
    changed: new Set(changedPaths),
    provenance,
  };
}

/**
 * A section as an EvidencePack candidate: its lexical signals plus the
 * symbol, proximity, test and change signals, and any strategy-specific ones
 * in `extra`, which may override `proximity`.
 */
export function sectionCandidate(
  section: WikiSection,
  lexical: LexicalScore,
  context: CandidateContext,
  extra: EvidenceSignals = {},
): EvidenceCandidate {
  const foldedText = foldCase(section.text);
  const { identifiers, anchorPaths, changed } = context;
  const symbol = identifiers.length
    ? identifiers.filter(
        (name) => section.referenceSymbols.includes(name) || foldedText.includes(foldCase(name)),
      ).length / identifiers.length
    : 0;
  const paths = section.referencePaths;
  return {
    id: sectionId(section),
    kind: "page-section",
    location: {
      slug: section.slug,
      ...(section.pageId ? { pageId: section.pageId } : {}),
      title: section.title,
      ...(section.heading ? { heading: section.heading } : {}),
    },
    provenance: context.provenance,
    signals: {
      query: lexical.query,
      page: lexical.page,
      title: lexical.title,
      symbol,
      proximity: jaccard(paths, anchorPaths),
      test: paths.length ? paths.filter(isTestPath).length / paths.length : 0,
      change: paths.length && changed.size ? paths.filter((p) => changed.has(p)).length / paths.length : 0,
      ...extra,
    },
    text: section.text,
    summary: [`${section.title}${section.heading ? ` › ${section.heading}` : ""}`, section.purpose]
      .filter(Boolean)
      .join(": "),
  };
}

/**
 * Score and cap a section list for one question. Pure, so tests and COD-207's
 * alternatives can drive it without a wiki on disk.
 */
export function wikiCandidates(
  sections: readonly WikiSection[],
  question: string,
  opts: { cap?: number; changedPaths?: readonly string[] } = {},
): { candidates: EvidenceCandidate[]; retrieval: EvidenceRetrieval } {
  const cap = opts.cap ?? DEFAULT_WIKI_CANDIDATE_CAP;
  const scores = scoreLexical(sections, question);
  const relevant = sections
    .map((section, i) => ({ section, lexical: scores[i] }))
    .filter((entry) => entry.lexical.base > 0)
    .sort((a, b) => b.lexical.base - a.lexical.base || compareSectionIds(a.section, b.section));
  const context = candidateContext(
    question,
    relevant[0]?.section.referencePaths ?? [],
    WIKI_LEXICAL_STRATEGY,
    opts.changedPaths,
  );
  return {
    candidates: relevant
      .slice(0, cap)
      .map(({ section, lexical }) => sectionCandidate(section, lexical, context)),
    retrieval: { strategy: WIKI_LEXICAL_STRATEGY, scanned: sections.length, cap },
  };
}

/** Every section of every Page, in slug order, and a content digest of the wiki. */
export async function loadWikiSections(
  wikiDir: string,
): Promise<{ sections: WikiSection[]; wikiDigest: string }> {
  return wikiSections(await loadWikiPages(wikiDir));
}

/**
 * {@link loadWikiSections} over Pages already loaded. Pages are taken in slug
 * code-unit order, never in the order given: a directory listing's order
 * depends on the filesystem, and the digest is part of the pack's revision.
 */
export function wikiSections(
  loaded: readonly LoadedPage[],
): { sections: WikiSection[]; wikiDigest: string } {
  const pages = [...loaded].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const hash = createHash("sha256");
  for (const page of pages) hash.update(`${page.slug}\0${page.source.replace(/\r\n/g, "\n")}\0`);
  return { sections: pages.flatMap(pageSections), wikiDigest: hash.digest("hex").slice(0, 16) };
}
