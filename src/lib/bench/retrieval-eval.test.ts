import { describe, expect, it } from "vitest";
import {
  HASHED_SUBWORD_EMBEDDER,
  RETRIEVAL_STRATEGIES,
  retrieveWikiCandidates,
  type Embedder,
} from "@/lib/evidence/retrieval";
import type { WikiSection } from "@/lib/evidence/wiki-candidates";
import {
  deriveRetrievalQueries,
  evaluateQuery,
  renderRetrievalStudy,
  retrievalMetrics,
  runRetrievalStudy,
  studyConfig,
  type QueryResult,
} from "./retrieval-eval";

function section(slug: string, text: string, extra: Partial<WikiSection> = {}): WikiSection {
  return {
    slug,
    pageId: null,
    title: slug,
    purpose: "",
    heading: null,
    index: 0,
    text,
    referencePaths: [],
    referenceSymbols: [],
    parentId: null,
    links: [],
    ...extra,
  };
}

/** Similarity to every question fixed per section, keyed by its title (the text's first word). */
function fixedSimilarity(byTitle: Record<string, number>): Embedder {
  const unit = (similarity: number) => Float64Array.of(similarity, Math.sqrt(1 - similarity * similarity));
  return {
    model: "fixed",
    version: 1,
    dims: 2,
    fit: (texts) => ({
      vectors: texts.map((text) => unit(byTitle[text.split(" ")[0]] ?? 0)),
      embed: () => unit(1),
    }),
  };
}

describe("deriveRetrievalQueries", () => {
  const pages = [
    { slug: "b", purpose: "Explain the pool.", capabilities: [{ symbol: "poolFor", purpose: "Find the pool for a key" }], symbols: ["poolFor", "Agent"] },
    { slug: "a", purpose: null, capabilities: [{ symbol: "poolFor", purpose: "Find the pool for a key" }], symbols: ["poolFor"] },
    { slug: "c", purpose: "  ", capabilities: [], symbols: ["poolFor", "x"] },
    { slug: "d", purpose: "D.", capabilities: [], symbols: ["poolFor"] },
  ];

  it("derives each type with its known answer, deterministically", () => {
    const queries = deriveRetrievalQueries(pages, [{ id: "qa-1", question: "Q?", gold: ["b"] }]);
    expect(queries).toEqual([
      { type: "manifest", id: "manifest:qa-1", question: "Q?", gold: ["b"] },
      { type: "purpose", id: "purpose:b", question: "Explain the pool.", gold: ["b"] },
      { type: "purpose", id: "purpose:d", question: "D.", gold: ["d"] },
      { type: "capability", id: "capability:a:Find the pool for a key", question: "Find the pool for a key", gold: ["a", "b"] },
      // poolFor is cited by four Pages, too generic to answer; x is too short.
      { type: "symbol", id: "symbol:Agent", question: "Where is `Agent` documented?", gold: ["b"] },
    ]);
  });

  it("caps a type by spreading over the sorted list", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ slug: `p${i}`, purpose: `P${i}`, capabilities: [], symbols: [] }));
    const ids = deriveRetrievalQueries(many, [], 3).map((q) => q.id);
    expect(ids).toEqual(["purpose:p0", "purpose:p3", "purpose:p6"]);
  });
});

describe("evaluateQuery", () => {
  const corpus = {
    digest: "d",
    sections: [
      section("pool", "The pool bounds invocations and queues waiters."),
      section("other", "Waiters are mentioned here too."),
    ],
  };
  const query = { type: "purpose" as const, id: "q", question: "How does the pool bound invocations?", gold: ["pool"] };

  it("ranks Pages by the shared selection and scores the pack", () => {
    let clock = 0;
    const result = evaluateQuery("lexical", corpus, query, { config: studyConfig(1000), now: () => (clock += 5) });
    expect(result.pages[0]).toBe("pool");
    expect(result.firstGoldRank).toBe(1);
    expect(result.inPack).toBe(true);
    expect(result.evidencePrecision).toBeGreaterThan(0.5);
    expect(result.latencyMs).toBe(5);
    expect(result.fallback).toBeNull();
  });

  it("ranks Pages by the shared selection's scores, not by the retriever's own order", () => {
    const disagreeing = {
      digest: "disagree",
      sections: [
        section("pool", "The pool bounds invocations and queues waiters."),
        section("other", "Invocations are mentioned here too."),
        section("middle", "Nothing lexical here."),
      ],
    };
    // Lexical ranks pool 1, other 2; semantic ranks other 1, middle 2, pool 3.
    const retrieve = { embedder: fixedSimilarity({ other: 0.9, middle: 0.5, pool: 0.2 }), indexCache: new Map() };
    const fused = retrieveWikiCandidates("hybrid", disagreeing, query.question, retrieve);
    expect(fused.candidates.map((c) => c.location.slug)).toEqual(["other", "pool", "middle"]);

    const config = studyConfig(1000);
    const result = evaluateQuery("hybrid", disagreeing, query, { config, retrieve });
    expect(result.pages).toEqual(["pool", "other", "middle"]);
    expect(result.firstGoldRank).toBe(1);
    expect(evaluateQuery("hybrid", disagreeing, { ...query, gold: ["other"] }, { config, retrieve }).firstGoldRank).toBe(2);
  });

  it("reports a miss as no rank", () => {
    const result = evaluateQuery("lexical", corpus, { ...query, gold: ["absent"] }, { config: studyConfig(1000) });
    expect(result.firstGoldRank).toBeNull();
    expect(result.inPack).toBe(false);
  });
});

describe("runRetrievalStudy", () => {
  it("times the index build on its own and never inside a query, whatever the strategy order", () => {
    const corpus = { digest: "d", sections: [section("pool", "The pool bounds invocations and queues waiters.")] };
    const queries = [
      { type: "purpose" as const, id: "q1", question: "How does the pool bound invocations?", gold: ["pool"] },
      { type: "purpose" as const, id: "q2", question: "What queues waiters?", gold: ["pool"] },
    ];
    let clock = 0;
    let fits = 0;
    // A build that costs 1000 ms on the fake clock, so a rebuild inside a timed query would show.
    const slow: Embedder = {
      ...HASHED_SUBWORD_EMBEDDER,
      fit: (texts) => {
        fits += 1;
        clock += 1000;
        return HASHED_SUBWORD_EMBEDDER.fit(texts);
      },
    };
    const { results, indexBuildMs } = runRetrievalStudy(corpus, queries, [...RETRIEVAL_STRATEGIES].reverse(), {
      config: studyConfig(1000),
      embedder: slow,
      now: () => (clock += 5),
    });
    expect(fits).toBe(1);
    expect(indexBuildMs).toBe(1005);
    for (const strategy of RETRIEVAL_STRATEGIES) {
      expect(results[strategy].map((r) => [r.query.id, r.latencyMs])).toEqual([
        ["q1", 5],
        ["q2", 5],
      ]);
    }
  });
});

describe("retrievalMetrics", () => {
  const result = (rank: number | null, inPack = rank !== null): QueryResult => ({
    query: { type: "symbol", id: String(rank), question: "", gold: [] },
    pages: [],
    firstGoldRank: rank,
    inPack,
    evidencePrecision: inPack ? 0.5 : 0,
    latencyMs: rank ?? 100,
    fallback: null,
  });

  it("computes Recall@K, MRR and pack recall", () => {
    const metrics = retrievalMetrics([result(1), result(4), result(null)]);
    expect(metrics).toMatchObject({ n: 3, recallAt1: 1 / 3, recallAt3: 1 / 3, recallAt5: 2 / 3, recallAt10: 2 / 3, packRecall: 2 / 3 });
    expect(metrics.mrr).toBeCloseTo((1 + 0.25) / 3);
    expect(metrics.evidencePrecision).toBeCloseTo(1 / 3);
  });

  it("is all zeros for no queries", () => {
    expect(retrievalMetrics([])).toMatchObject({ n: 0, mrr: 0, recallAt1: 0 });
  });

  it("renders one row per strategy and type", () => {
    const table = renderRetrievalStudy([{ strategy: "lexical", type: "all", metrics: retrievalMetrics([result(1)]) }]);
    expect(table.split("\n")).toHaveLength(3);
    expect(table).toContain("lexical | all | 1 | 1.000");
  });
});
