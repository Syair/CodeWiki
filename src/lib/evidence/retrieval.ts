/**
 * Retrieval strategies behind the EvidencePack candidate seam (COD-207).
 *
 * Every strategy takes the same corpus, which is every Page section, and the
 * same question. It returns at most `cap` candidates with the shared lexical
 * signals, plus its own, and a versioned record of how it produced them.
 * Selection (`pack.ts`) is identical for all of them, so a benchmark that
 * swaps the strategy measures retrieval and nothing else.
 *
 * - `lexical`: IDF-weighted term coverage (`wiki-candidates.ts`).
 * - `expanded`: lexical seeds, plus every Page whose References cite a
 *   symbol the question names, plus all of their one-hop neighbors. A
 *   neighbor is a forest parent or child, a CrossLink in either direction,
 *   or a Page whose cited files overlap a seed's. Proximity becomes that
 *   edge's strength.
 * - `hybrid`: lexical fused with a vector space by reciprocal rank. Each
 *   section's vector comes from an {@link Embedder} into an index keyed by
 *   the wiki's content digest. The shipped embedder hashes words and their
 *   character trigrams with TF-IDF weights, so it bridges morphology
 *   ("concurrent" and "concurrency") but not synonyms. A neural embedder
 *   plugs into the same interface.
 * - `reranked`: the lexical pool re-scored by BM25 plus adjacent-term
 *   matches, then cut to the cap in the reranker's order.
 *
 * All four are deterministic: no clock, no randomness, and ties are broken by
 * section id in code-unit order.
 */

import { LruMap } from "@/lib/util/memo";
import { jaccard } from "@/lib/wiki/text-match";
import type { EvidenceCandidate, EvidenceIndex, EvidenceRetrieval } from "./pack";
import {
  DEFAULT_WIKI_CANDIDATE_CAP,
  WIKI_LEXICAL_STRATEGY,
  candidateContext,
  compareSectionIds,
  contentTerms,
  lexicalTerms,
  queryTerms,
  questionIdentifiers,
  scoreLexical,
  sectionCandidate,
  wikiCandidates,
  type LexicalScore,
  type WikiSection,
} from "./wiki-candidates";

export const RETRIEVAL_STRATEGIES = ["lexical", "expanded", "hybrid", "reranked"] as const;
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number];

/** Each strategy's provenance label and version, as packs and treatments record them. */
export const STRATEGY_IDENTITY: Record<RetrievalStrategy, { name: string; version: number }> = {
  lexical: { name: WIKI_LEXICAL_STRATEGY, version: 1 },
  expanded: { name: "wiki-expanded", version: 1 },
  hybrid: { name: "wiki-hybrid", version: 1 },
  // v2 reads term adjacency with only stop words removed on both sides; v1
  // dropped every non-query term from the section and repeated terms from
  // the question, so pairs far apart in either counted as adjacent.
  reranked: { name: "wiki-reranked", version: 2 },
};

/**
 * The strategy an EvidencePack uses unless told otherwise: `hybrid`, which led
 * the COD-207 study offline (MRR 0.829 vs 0.798 for lexical) and end to end.
 * Its own fallback is `lexical`.
 */
export const DEFAULT_RETRIEVAL_STRATEGY: RetrievalStrategy = "hybrid";

export function isRetrievalStrategy(value: string): value is RetrievalStrategy {
  return (RETRIEVAL_STRATEGIES as readonly string[]).includes(value);
}

/** The sections of one wiki and the digest that names its content. */
export type WikiCorpus = { sections: readonly WikiSection[]; digest: string };

export type RetrievalOutcome = {
  candidates: EvidenceCandidate[];
  retrieval: EvidenceRetrieval;
  /**
   * Whether this call built its index rather than reusing a cached one. Kept
   * out of `retrieval`, which is part of the pack's identity: whether a cache
   * was warm says nothing about what was selected.
   */
  indexBuilt?: boolean;
};

export type RetrieveOptions = {
  cap?: number;
  changedPaths?: readonly string[];
  /** The `hybrid` vector space; {@link HASHED_SUBWORD_EMBEDDER} by default. */
  embedder?: Embedder;
  /** Where `hybrid` keeps indexes between calls; a module-level cache by default. */
  indexCache?: SemanticIndexCache;
};

export function retrieveWikiCandidates(
  strategy: RetrievalStrategy,
  corpus: WikiCorpus,
  question: string,
  options: RetrieveOptions = {},
): RetrievalOutcome {
  switch (strategy) {
    case "lexical": {
      const outcome = wikiCandidates(corpus.sections, question, options);
      return { ...outcome, retrieval: { ...outcome.retrieval, version: STRATEGY_IDENTITY.lexical.version } };
    }
    case "expanded":
      return expandedCandidates(corpus, question, options);
    case "hybrid":
      return hybridCandidates(corpus, question, options);
    case "reranked":
      return rerankedCandidates(corpus, question, options);
  }
}

type Ranked = { section: WikiSection; lexical: LexicalScore; order: number };

function byOrder(a: Ranked, b: Ranked): number {
  return b.order - a.order || compareSectionIds(a.section, b.section);
}

function identity(strategy: RetrievalStrategy, corpus: WikiCorpus, cap: number): EvidenceRetrieval {
  const { name, version } = STRATEGY_IDENTITY[strategy];
  return { strategy: name, version, scanned: corpus.sections.length, cap };
}

/* ------------------------------------------------------------------ */
/* expanded                                                            */
/* ------------------------------------------------------------------ */

/** Pages whose best section seeds the expansion. */
export const EXPANSION_SEED_PAGES = 5;
/** The least cited-file overlap that makes two Pages neighbors. */
export const EXPANSION_MIN_OVERLAP = 0.2;
/** How much proximity lifts a candidate in the retriever's own cut. */
const EXPANSION_ORDER_WEIGHT = 0.5;

type PageNode = { slug: string; id: string | null; parentId: string | null; links: readonly string[]; paths: readonly string[] };

/** The strength of the strongest edge between two Pages, in [0, 1]. */
export function pageEdge(a: PageNode, b: PageNode): number {
  if (a.slug === b.slug) return 1;
  const linked =
    (a.id !== null && (b.parentId === a.id || b.links.includes(a.id))) ||
    (b.id !== null && (a.parentId === b.id || a.links.includes(b.id)));
  if (linked) return 1;
  const overlap = jaccard(a.paths, b.paths);
  return overlap >= EXPANSION_MIN_OVERLAP ? overlap : 0;
}

function expandedCandidates(corpus: WikiCorpus, question: string, options: RetrieveOptions): RetrievalOutcome {
  const cap = options.cap ?? DEFAULT_WIKI_CANDIDATE_CAP;
  const { sections } = corpus;
  const scores = scoreLexical(sections, question);

  const pages = new Map<string, PageNode>();
  const best = new Map<string, number>();
  sections.forEach((section, i) => {
    if (!pages.has(section.slug)) {
      pages.set(section.slug, {
        slug: section.slug,
        id: section.pageId,
        parentId: section.parentId,
        links: section.links,
        paths: section.referencePaths,
      });
    }
    best.set(section.slug, Math.max(best.get(section.slug) ?? 0, scores[i].base));
  });
  const seeds = [...best.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, EXPANSION_SEED_PAGES)
    .map(([slug]) => pages.get(slug)!);
  // A Page can cite a symbol its prose never names; the Reference is the
  // code-specific evidence lexical matching cannot see.
  const identifiers = questionIdentifiers(question);
  if (identifiers.length) {
    const citing = new Set<string>();
    for (const section of sections) {
      if (identifiers.some((name) => section.referenceSymbols.includes(name))) citing.add(section.slug);
    }
    for (const slug of [...citing].sort()) {
      if (!seeds.some((seed) => seed.slug === slug)) seeds.push(pages.get(slug)!);
    }
  }

  const proximity = new Map<string, number>();
  for (const page of pages.values()) {
    let strongest = 0;
    for (const seed of seeds) strongest = Math.max(strongest, pageEdge(seed, page));
    if (strongest > 0) proximity.set(page.slug, strongest);
  }

  const leads = new Set<string>();
  const pool: Ranked[] = [];
  sections.forEach((section, i) => {
    const near = proximity.get(section.slug) ?? 0;
    // A neighbor with no lexical match still offers its lead section: the
    // part of a Page that says what it is about.
    const lead = near > 0 && !leads.has(section.slug);
    if (lead) leads.add(section.slug);
    if (scores[i].base > 0 || lead) {
      pool.push({ section, lexical: scores[i], order: scores[i].base + EXPANSION_ORDER_WEIGHT * near });
    }
  });
  pool.sort(byOrder);

  const context = candidateContext(question, [], STRATEGY_IDENTITY.expanded.name, options.changedPaths);
  return {
    candidates: pool
      .slice(0, cap)
      .map(({ section, lexical }) =>
        sectionCandidate(section, lexical, context, { proximity: proximity.get(section.slug) ?? 0 }),
      ),
    retrieval: identity("expanded", corpus, cap),
  };
}

/* ------------------------------------------------------------------ */
/* hybrid                                                              */
/* ------------------------------------------------------------------ */

/** Turns texts into vectors. Pure and versioned: a new version is a new index. */
export type Embedder = {
  model: string;
  version: number;
  dims: number;
  /** Fits whatever corpus statistics it needs, then embeds the corpus and returns a query embedder. */
  fit(texts: readonly string[]): { vectors: Float64Array[]; embed(text: string): Float64Array };
};

export type SemanticIndex = {
  model: string;
  modelVersion: number;
  digest: string;
  vectors: Float64Array[];
  embed(text: string): Float64Array;
};

/** Bounded and recency-ordered when it is an {@link LruMap}, as the default is. */
export type SemanticIndexCache = Map<string, SemanticIndex>;

/**
 * Indexes kept across calls; one per wiki content digest and embedder version.
 * The default cache lives as long as the app server and every wiki edit is a
 * new digest, so this bound is what keeps it from growing by an index per edit.
 */
export const INDEX_CACHE_MAX = 4;
const defaultIndexCache: SemanticIndexCache = new LruMap(INDEX_CACHE_MAX);

/** The reciprocal-rank-fusion constant (Cormack et al.), damping the head. */
export const RRF_K = 60;
/** The least similarity at which a section with no lexical match may join the pool. */
export const SEMANTIC_FLOOR = 0.1;

const SUBWORD_DIMS = 1024;

/** FNV-1a, 32-bit: a stable, dependency-free hash for feature buckets. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function features(text: string): Map<number, number> {
  const counts = new Map<number, number>();
  const add = (feature: string, weight: number) => {
    const bucket = fnv1a(feature) % SUBWORD_DIMS;
    counts.set(bucket, (counts.get(bucket) ?? 0) + weight);
  };
  for (const term of lexicalTerms(text)) {
    add(`w:${term}`, 1);
    if (term.length >= 4) {
      const padded = `<${term}>`;
      for (let i = 0; i + 3 <= padded.length; i += 1) add(`t:${padded.slice(i, i + 3)}`, 0.5);
    }
  }
  return counts;
}

/**
 * The shipped embedder: words and their character trigrams, hashed into 1,024
 * buckets with log term frequency and corpus IDF, then L2-normalized. It has no
 * dependency and no model file, so its "pin" is this code and its version.
 */
export const HASHED_SUBWORD_EMBEDDER: Embedder = {
  model: "hashed-subword",
  version: 1,
  dims: SUBWORD_DIMS,
  fit(texts) {
    const bags = texts.map(features);
    const df = new Float64Array(SUBWORD_DIMS);
    for (const bag of bags) for (const bucket of bag.keys()) df[bucket] += 1;
    const idf = Float64Array.from(df, (count) => Math.log(1 + texts.length / (1 + count)));
    const vectorOf = (bag: Map<number, number>) => {
      const vector = new Float64Array(SUBWORD_DIMS);
      for (const [bucket, tf] of bag) vector[bucket] = Math.log1p(tf) * idf[bucket];
      let norm = 0;
      for (const value of vector) norm += value * value;
      norm = Math.sqrt(norm);
      if (norm > 0) for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
      return vector;
    };
    return { vectors: bags.map(vectorOf), embed: (text) => vectorOf(features(text)) };
  },
};

function sectionText(section: WikiSection): string {
  return `${section.title} ${section.heading ?? ""} ${section.text}`;
}

function indexKey(embedder: Embedder, digest: string): string {
  return `${embedder.model}@${embedder.version}:${digest}`;
}

/**
 * The index for this corpus: reused only when it was built from the same
 * content digest by the same embedder version, and rebuilt otherwise. A
 * changed Page changes the digest, so a stale index can never be read.
 */
export function semanticIndex(
  corpus: WikiCorpus,
  embedder: Embedder = HASHED_SUBWORD_EMBEDDER,
  cache: SemanticIndexCache = defaultIndexCache,
): { index: SemanticIndex; built: boolean } {
  const key = indexKey(embedder, corpus.digest);
  const hit = cache.get(key);
  if (hit && hit.digest === corpus.digest && hit.vectors.length === corpus.sections.length) {
    return { index: hit, built: false };
  }
  const fitted = embedder.fit(corpus.sections.map(sectionText));
  const index: SemanticIndex = {
    model: embedder.model,
    modelVersion: embedder.version,
    digest: corpus.digest,
    vectors: fitted.vectors,
    embed: fitted.embed,
  };
  cache.set(key, index);
  return { index, built: true };
}

function cosine(a: Float64Array, b: Float64Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return Math.max(0, Math.min(1, dot));
}

/** 1-based ranks by descending score, ties by section id; unranked when the score is 0. */
function ranks(sections: readonly WikiSection[], scores: readonly number[]): Map<number, number> {
  const order = sections
    .map((section, i) => ({ section, i, score: scores[i] }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || compareSectionIds(a.section, b.section));
  return new Map(order.map((entry, rank) => [entry.i, rank + 1]));
}

function hybridCandidates(corpus: WikiCorpus, question: string, options: RetrieveOptions): RetrievalOutcome {
  const cap = options.cap ?? DEFAULT_WIKI_CANDIDATE_CAP;
  const { sections } = corpus;
  const lexicalOnly = (fallback: string, index?: EvidenceIndex): RetrievalOutcome => {
    const outcome = wikiCandidates(sections, question, options);
    return {
      candidates: outcome.candidates.map((candidate) => ({
        ...candidate,
        provenance: STRATEGY_IDENTITY.hybrid.name,
      })),
      retrieval: { ...identity("hybrid", corpus, cap), ...(index ? { index } : {}), fallback },
      ...(built !== undefined ? { indexBuilt: built } : {}),
    };
  };

  let index: SemanticIndex;
  let built: boolean | undefined;
  let query: Float64Array;
  try {
    ({ index, built } = semanticIndex(corpus, options.embedder, options.indexCache));
    query = index.embed(question);
  } catch {
    return lexicalOnly("semantic-failed");
  }
  const indexRecord: EvidenceIndex = {
    model: index.model,
    modelVersion: index.modelVersion,
    digest: index.digest,
  };

  const similarity = index.vectors.map((vector) => cosine(vector, query));
  const strongest = Math.max(0, ...similarity);
  if (!(strongest > 0)) return lexicalOnly("semantic-empty", indexRecord);

  const scores = scoreLexical(sections, question);
  const lexicalRank = ranks(sections, scores.map((score) => score.base));
  const semanticRank = ranks(sections, similarity);
  const pool: Ranked[] = [];
  sections.forEach((section, i) => {
    if (scores[i].base <= 0 && similarity[i] < SEMANTIC_FLOOR) return;
    const fused =
      (lexicalRank.has(i) ? 1 / (RRF_K + lexicalRank.get(i)!) : 0) +
      (semanticRank.has(i) ? 1 / (RRF_K + semanticRank.get(i)!) : 0);
    pool.push({ section, lexical: scores[i], order: fused });
  });
  pool.sort(byOrder);

  const anchor = pool[0]?.section.referencePaths ?? [];
  const context = candidateContext(question, anchor, STRATEGY_IDENTITY.hybrid.name, options.changedPaths);
  const position = new Map(sections.map((section, i) => [section, i]));
  return {
    candidates: pool.slice(0, cap).map(({ section, lexical }) =>
      sectionCandidate(section, lexical, context, {
        semantic: similarity[position.get(section)!] / strongest,
      }),
    ),
    retrieval: { ...identity("hybrid", corpus, cap), index: indexRecord },
    indexBuilt: built,
  };
}

/* ------------------------------------------------------------------ */
/* reranked                                                            */
/* ------------------------------------------------------------------ */

/** How many lexical candidates the reranker re-scores, as a multiple of the cap. */
export const RERANK_DEPTH = 2;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** BM25's share of the rerank score; adjacent query-term pairs take the rest. */
const RERANK_BM25_SHARE = 0.7;

/** The distinct adjacent pairs of a content-term sequence, as "a b". */
function termPairs(terms: readonly string[]): string[] {
  const pairs = new Set<string>();
  for (let i = 0; i + 1 < terms.length; i += 1) pairs.add(`${terms[i]} ${terms[i + 1]}`);
  return [...pairs];
}

/** A section's terms for BM25, and its content terms in order for adjacency. */
type SectionDoc = { terms: string[]; content: string[] };

function sectionDoc(section: WikiSection): SectionDoc {
  return { terms: lexicalTerms(section.text), content: contentTerms(section.text) };
}

/** Each section's term sequences, once per section list, as `termIndex` does for sets. */
const docCache = new WeakMap<readonly WikiSection[], SectionDoc[]>();

function sectionDocs(sections: readonly WikiSection[]): SectionDoc[] {
  const hit = docCache.get(sections);
  if (hit) return hit;
  const docs = sections.map(sectionDoc);
  docCache.set(sections, docs);
  return docs;
}

/**
 * BM25 over the section text, normalized against the pool's best, plus the
 * share of the question's distinct adjacent term pairs that are adjacent in
 * the section too. Adjacency is read from both texts in order with only stop
 * words removed: a repeated question term still pairs with its real
 * neighbors, and two query terms with other content between them in the
 * section are not adjacent.
 */
export function rerankScores(
  sections: readonly WikiSection[],
  pool: readonly WikiSection[],
  question: string,
): number[] {
  const terms = queryTerms(question);
  const pairs = termPairs(contentTerms(question));
  const wanted = new Set(pairs);
  const termSet = new Set(terms);
  const docs = sectionDocs(sections);
  const avgdl = docs.reduce((sum, doc) => sum + doc.terms.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc.terms)) if (termSet.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const docOf = new Map(sections.map((section, i) => [section, docs[i]]));

  const raw = pool.map((section) => {
    const doc = docOf.get(section) ?? sectionDoc(section);
    const tf = new Map<string, number>();
    for (const term of doc.terms) if (termSet.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
    let bm25 = 0;
    for (const term of terms) {
      const f = tf.get(term) ?? 0;
      if (!f) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      bm25 += (idf * f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * doc.terms.length) / avgdl));
    }
    const matched = new Set<string>();
    const { content } = doc;
    for (let i = 0; i + 1 < content.length; i += 1) {
      if (!termSet.has(content[i]) || !termSet.has(content[i + 1])) continue;
      const pair = `${content[i]} ${content[i + 1]}`;
      if (wanted.has(pair)) matched.add(pair);
    }
    return { bm25, pairShare: pairs.length ? matched.size / pairs.length : 0 };
  });
  const topBm25 = Math.max(0, ...raw.map((r) => r.bm25));
  return raw.map(
    ({ bm25, pairShare }) =>
      RERANK_BM25_SHARE * (topBm25 > 0 ? bm25 / topBm25 : 0) + (1 - RERANK_BM25_SHARE) * pairShare,
  );
}

function rerankedCandidates(corpus: WikiCorpus, question: string, options: RetrieveOptions): RetrievalOutcome {
  const cap = options.cap ?? DEFAULT_WIKI_CANDIDATE_CAP;
  const { sections } = corpus;
  const scores = scoreLexical(sections, question);
  const lexicalPool = sections
    .map((section, i) => ({ section, lexical: scores[i], order: scores[i].base }))
    .filter((entry) => entry.order > 0)
    .sort(byOrder)
    .slice(0, cap * RERANK_DEPTH);
  const reranked = rerankScores(sections, lexicalPool.map((entry) => entry.section), question);
  const top = Math.max(0, ...reranked);
  const pool = lexicalPool
    .map((entry, i) => ({ ...entry, rerank: top > 0 ? reranked[i] / top : 0, order: reranked[i] }))
    .sort(byOrder);

  const anchor = pool[0]?.section.referencePaths ?? [];
  const context = candidateContext(question, anchor, STRATEGY_IDENTITY.reranked.name, options.changedPaths);
  return {
    candidates: pool
      .slice(0, cap)
      .map(({ section, lexical, rerank }) => sectionCandidate(section, lexical, context, { rerank })),
    retrieval: identity("reranked", corpus, cap),
  };
}
