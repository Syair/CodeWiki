/**
 * The offline retrieval study (COD-207): every strategy, the same queries,
 * the same selection, scored against known answers without an Agent call.
 *
 * End-to-end `qa` trials cost money and are noisy (see COD-204's A/A
 * control). Retrieval itself is deterministic, so it can be measured on many
 * queries at no cost, and per query type. That is where a strategy's wins and
 * failures show up, instead of disappearing into one average.
 *
 * The queries come from the wiki itself, each with a known answer:
 *
 * - `manifest`: the benchmark's own `qa` questions, with their human gold.
 * - `purpose`: a Page's one-line purpose, which is not part of its body,
 *   asks for that Page. This is known-item search in paraphrase.
 * - `capability`: a Capability's intent prose asks for the Pages declaring
 *   it. This is how a reuser searches.
 * - `symbol`: "Where is `X` documented?" asks for the Pages citing symbol X,
 *   for symbols cited by at most three Pages. This is how a developer
 *   searches.
 *
 * The derived types are proxies. A Page's purpose shares its author with the
 * Page, so `purpose` is easier than a stranger's question. The report says
 * so, and weighs `manifest` separately.
 *
 * `symbol` gold is circular for `expanded`. The gold is read from the Pages'
 * symbol References, and `expanded` seeds from exactly that field, so every
 * gold Page enters its candidates by construction. Its `symbol` scores are
 * therefore an upper bound, not evidence that seeding finds the right Pages;
 * that takes gold a person wrote. The shared `symbol` signal reads the same
 * field for every strategy, but only for candidates a strategy found on its
 * own.
 */

import { compareCandidates, scoreCandidate, resolveEvidenceConfig, selectEvidencePack } from "@/lib/evidence/pack";
import type { EvidenceSelectionConfig } from "@/lib/evidence/pack";
import {
  retrieveWikiCandidates,
  semanticIndex,
  type Embedder,
  type RetrievalStrategy,
  type RetrieveOptions,
  type WikiCorpus,
} from "@/lib/evidence/retrieval";

export const RETRIEVAL_QUERY_TYPES = ["manifest", "purpose", "capability", "symbol"] as const;
export type RetrievalQueryType = (typeof RETRIEVAL_QUERY_TYPES)[number];

export type RetrievalQuery = {
  type: RetrievalQueryType;
  /** Stable within a study: the type and the source it was derived from. */
  id: string;
  question: string;
  /** Page slugs that answer it. */
  gold: string[];
};

/** What query derivation reads from a Page. */
export type QuerySourcePage = {
  slug: string;
  purpose: string | null;
  capabilities: { symbol: string; purpose: string }[];
  symbols: string[];
};

/** Most queries one derived type contributes, so no type outweighs the rest by volume. */
export const MAX_QUERIES_PER_TYPE = 150;
/** A symbol cited by more Pages than this is too generic to have an answer. */
const MAX_SYMBOL_GOLD = 3;

/** Every `step`-th item, so a capped sample still spans the whole sorted list. */
function spread<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]);
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function deriveRetrievalQueries(
  pages: readonly QuerySourcePage[],
  manifest: readonly { id: string; question: string; gold: string[] }[],
  max = MAX_QUERIES_PER_TYPE,
): RetrievalQuery[] {
  const purpose = pages
    .filter((page) => page.purpose?.trim())
    .map((page) => ({ type: "purpose" as const, id: `purpose:${page.slug}`, question: page.purpose!, gold: [page.slug] }))
    .sort(byId);

  const capabilityGold = new Map<string, Set<string>>();
  for (const page of pages) {
    for (const capability of page.capabilities) {
      const text = capability.purpose.trim();
      if (!text) continue;
      const gold = capabilityGold.get(text) ?? new Set<string>();
      gold.add(page.slug);
      capabilityGold.set(text, gold);
    }
  }
  const capability = [...capabilityGold.entries()]
    .map(([question, gold]) => ({
      type: "capability" as const,
      id: `capability:${[...gold].sort()[0]}:${question.slice(0, 40)}`,
      question,
      gold: [...gold].sort(),
    }))
    .sort(byId);

  const citing = new Map<string, Set<string>>();
  for (const page of pages) {
    for (const symbol of page.symbols) {
      const gold = citing.get(symbol) ?? new Set<string>();
      gold.add(page.slug);
      citing.set(symbol, gold);
    }
  }
  const symbol = [...citing.entries()]
    .filter(([name, gold]) => gold.size <= MAX_SYMBOL_GOLD && name.length >= 4)
    .map(([name, gold]) => ({
      type: "symbol" as const,
      id: `symbol:${name}`,
      question: `Where is \`${name}\` documented?`,
      gold: [...gold].sort(),
    }))
    .sort(byId);

  return [
    ...manifest.map((item) => ({ type: "manifest" as const, id: `manifest:${item.id}`, question: item.question, gold: item.gold })),
    ...spread(purpose, max),
    ...spread(capability, max),
    ...spread(symbol, max),
  ];
}

export type QueryResult = {
  query: RetrievalQuery;
  /** Distinct Page slugs in the shared selection's score order. */
  pages: string[];
  /** 1-based rank of the first gold Page, or null when none was retrieved. */
  firstGoldRank: number | null;
  /** Whether a gold Page made it into the pack at the evaluation budget. */
  inPack: boolean;
  /** The share of the pack's tokens that came from gold Pages. */
  evidencePrecision: number;
  latencyMs: number;
  fallback: string | null;
};

/**
 * Run one query through one strategy and the shared selection. Ranking uses
 * selection's own scores over every candidate. That is what a pack would
 * order them by at an unlimited budget, so strategies are compared by what
 * they make selection do, not by their internal order.
 */
export function evaluateQuery(
  strategy: RetrievalStrategy,
  corpus: WikiCorpus,
  query: RetrievalQuery,
  options: { config: EvidenceSelectionConfig; retrieve?: RetrieveOptions; now?: () => number },
): QueryResult {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const { candidates, retrieval } = retrieveWikiCandidates(strategy, corpus, query.question, options.retrieve);
  const latencyMs = now() - started;

  const weights = options.config.weights;
  const ordered = candidates
    .map((candidate) => ({ ...candidate, score: scoreCandidate(candidate.signals, weights) }))
    .sort(compareCandidates);
  const pages: string[] = [];
  for (const candidate of ordered) {
    const slug = candidate.location.slug;
    if (slug && !pages.includes(slug)) pages.push(slug);
  }
  const gold = new Set(query.gold);
  const index = pages.findIndex((slug) => gold.has(slug));

  const pack = selectEvidencePack({
    task: { workflow: "qa", query: query.question },
    revision: { sha: null },
    retrieval,
    candidates,
    config: options.config,
  });
  const goldTokens = pack.items
    .filter((item) => item.location.slug && gold.has(item.location.slug))
    .reduce((sum, item) => sum + item.tokens, 0);

  return {
    query,
    pages,
    firstGoldRank: index === -1 ? null : index + 1,
    inPack: goldTokens > 0,
    evidencePrecision: pack.usedTokens ? goldTokens / pack.usedTokens : 0,
    latencyMs,
    fallback: retrieval.fallback ?? null,
  };
}

/**
 * Every strategy over every query. The semantic index is built once, timed
 * on its own, into the cache every query then reads. An untimed pass of each
 * strategy fills the per-section term caches before any query is timed. So
 * no strategy's first query pays for either, and latency does not depend on
 * the order the strategies run in.
 */
export function runRetrievalStudy(
  corpus: WikiCorpus,
  queries: readonly RetrievalQuery[],
  strategies: readonly RetrievalStrategy[],
  options: { config: EvidenceSelectionConfig; embedder?: Embedder; now?: () => number },
): { results: Record<string, QueryResult[]>; indexBuildMs: number } {
  const now = options.now ?? (() => performance.now());
  const retrieve: RetrieveOptions = {
    indexCache: new Map(),
    ...(options.embedder ? { embedder: options.embedder } : {}),
  };
  const started = now();
  semanticIndex(corpus, options.embedder, retrieve.indexCache);
  const indexBuildMs = now() - started;
  for (const strategy of strategies) retrieveWikiCandidates(strategy, corpus, queries[0]?.question ?? "", retrieve);

  const results: Record<string, QueryResult[]> = {};
  for (const strategy of strategies) {
    results[strategy] = queries.map((query) =>
      evaluateQuery(strategy, corpus, query, { config: options.config, retrieve, now }),
    );
  }
  return { results, indexBuildMs };
}

export type RetrievalMetrics = {
  n: number;
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  recallAt10: number;
  mrr: number;
  packRecall: number;
  evidencePrecision: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  fallbacks: number;
};

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

export function retrievalMetrics(results: readonly QueryResult[]): RetrievalMetrics {
  const n = results.length;
  const share = (predicate: (r: QueryResult) => boolean) =>
    n ? results.filter(predicate).length / n : 0;
  const within = (k: number) => share((r) => r.firstGoldRank !== null && r.firstGoldRank <= k);
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  return {
    n,
    recallAt1: within(1),
    recallAt3: within(3),
    recallAt5: within(5),
    recallAt10: within(10),
    mrr: n ? results.reduce((sum, r) => sum + (r.firstGoldRank ? 1 / r.firstGoldRank : 0), 0) / n : 0,
    packRecall: share((r) => r.inPack),
    evidencePrecision: n ? results.reduce((sum, r) => sum + r.evidencePrecision, 0) / n : 0,
    latencyP50Ms: quantile(latencies, 0.5),
    latencyP95Ms: quantile(latencies, 0.95),
    fallbacks: results.filter((r) => r.fallback !== null).length,
  };
}

/** The study's selection: the shared defaults at one budget. */
export function studyConfig(budgetTokens: number): EvidenceSelectionConfig {
  return resolveEvidenceConfig({ budgetTokens });
}

function ratio(value: number): string {
  return value.toFixed(3);
}

export function renderRetrievalStudy(
  rows: readonly { strategy: RetrievalStrategy; type: RetrievalQueryType | "all"; metrics: RetrievalMetrics }[],
): string {
  const lines = [
    "strategy | queries | n | R@1 | R@3 | R@5 | R@10 | MRR | pack recall | evidence precision | p50 ms | p95 ms | fallbacks",
    "--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---",
  ];
  for (const { strategy, type, metrics: m } of rows) {
    lines.push(
      [
        strategy,
        type,
        m.n,
        ratio(m.recallAt1),
        ratio(m.recallAt3),
        ratio(m.recallAt5),
        ratio(m.recallAt10),
        ratio(m.mrr),
        ratio(m.packRecall),
        ratio(m.evidencePrecision),
        m.latencyP50Ms.toFixed(1),
        m.latencyP95Ms.toFixed(1),
        m.fallbacks,
      ].join(" | "),
    );
  }
  return lines.join("\n");
}
