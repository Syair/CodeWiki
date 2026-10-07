import { describe, expect, it } from "vitest";
import type { WikiSection } from "@/lib/evidence/wiki-candidates";
import {
  deriveRetrievalQueries,
  evaluateQuery,
  renderRetrievalStudy,
  retrievalMetrics,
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

  it("reports a miss as no rank", () => {
    const result = evaluateQuery("lexical", corpus, { ...query, gold: ["absent"] }, { config: studyConfig(1000) });
    expect(result.firstGoldRank).toBeNull();
    expect(result.inPack).toBe(false);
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
