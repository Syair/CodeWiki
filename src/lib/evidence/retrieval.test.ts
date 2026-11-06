import { describe, expect, it } from "vitest";
import { LruMap } from "@/lib/util/memo";
import { selectEvidencePack } from "./pack";
import {
  HASHED_SUBWORD_EMBEDDER,
  INDEX_CACHE_MAX,
  RETRIEVAL_STRATEGIES,
  SEMANTIC_FLOOR,
  STRATEGY_IDENTITY,
  isRetrievalStrategy,
  pageEdge,
  rerankScores,
  retrieveWikiCandidates,
  semanticIndex,
  type Embedder,
  type SemanticIndexCache,
  type WikiCorpus,
} from "./retrieval";
import type { WikiSection } from "./wiki-candidates";

function section(slug: string, text: string, extra: Partial<WikiSection> = {}): WikiSection {
  return {
    slug,
    pageId: `id-${slug}`,
    title: slug.replace(/-/g, " "),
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

const sections: WikiSection[] = [
  section("capacity-pool", "The pool bounds concurrent invocations. A waiter queues while the pool is full.", {
    referencePaths: ["src/capacity.ts"],
    referenceSymbols: ["poolFor"],
  }),
  section("capacity-pool", "Cancellation removes a queued waiter.", { index: 1, heading: "Cancellation", referencePaths: ["src/capacity.ts"] }),
  section("agent-execution", "Every invocation runs through the resolver.", {
    links: ["id-capacity-pool"],
    referencePaths: ["src/resolve.ts"],
  }),
  section("concurrency-notes", "Concurrency limits for invoking agents.", { referencePaths: ["src/capacity.ts", "src/x.ts"] }),
  section("mermaid", "Diagrams render on the client.", { referencePaths: ["src/mermaid.ts"] }),
  section("silent-citer", "This Page never names the function in prose.", { referenceSymbols: ["acquireSlot"] }),
];
const corpus: WikiCorpus = { sections, digest: "d1" };
const question = "How is the pool bounded when it is full?";

/**
 * An embedder whose similarity to every question is fixed per section, keyed
 * by the first word of the section's text (its title, by `section` above).
 */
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

describe("strategy selection", () => {
  it("knows exactly the four strategies", () => {
    expect([...RETRIEVAL_STRATEGIES]).toEqual(["lexical", "expanded", "hybrid", "reranked"]);
    expect(isRetrievalStrategy("hybrid")).toBe(true);
    expect(isRetrievalStrategy("neural")).toBe(false);
  });

  it("labels every candidate and the retrieval record with the strategy and its version", () => {
    for (const strategy of RETRIEVAL_STRATEGIES) {
      const { candidates, retrieval } = retrieveWikiCandidates(strategy, corpus, question, { indexCache: new Map() });
      const { name, version } = STRATEGY_IDENTITY[strategy];
      expect(retrieval).toMatchObject({ strategy: name, version, scanned: sections.length, cap: 48 });
      expect(candidates.length).toBeGreaterThan(0);
      expect(new Set(candidates.map((c) => c.provenance))).toEqual(new Set([name]));
      expect(candidates[0].id).toBe("wiki:capacity-pool#0");
    }
  });

  it("is deterministic, ties included, for every strategy", () => {
    const tied = [section("b-page", "pool pool"), section("a-page", "pool pool")];
    for (const strategy of RETRIEVAL_STRATEGIES) {
      const one = retrieveWikiCandidates(strategy, { sections: tied, digest: "t" }, "pool", { indexCache: new Map() });
      const two = retrieveWikiCandidates(strategy, { sections: tied, digest: "t" }, "pool", { indexCache: new Map() });
      expect(JSON.stringify(two)).toBe(JSON.stringify(one));
      expect(one.candidates.map((c) => c.id)).toEqual(["wiki:a-page#0", "wiki:b-page#0"]);
    }
  });

  it("holds the candidate ceiling for every strategy", () => {
    for (const strategy of RETRIEVAL_STRATEGIES) {
      const { candidates } = retrieveWikiCandidates(strategy, corpus, question, { cap: 2, indexCache: new Map() });
      expect(candidates.length).toBeLessThanOrEqual(2);
    }
  });
});

describe("expanded", () => {
  it("adds a linked neighbor's lead section with the edge as its proximity", () => {
    const { candidates } = retrieveWikiCandidates("expanded", corpus, question);
    const neighbor = candidates.find((c) => c.id === "wiki:agent-execution#0");
    expect(neighbor?.signals.proximity).toBe(1);
    expect(candidates.find((c) => c.id === "wiki:mermaid#0")).toBeUndefined();
  });

  it("seeds from Pages citing a symbol the question names, even when their prose does not", () => {
    const { candidates } = retrieveWikiCandidates("expanded", corpus, "Where is `acquireSlot` documented?");
    const citer = candidates.find((c) => c.id === "wiki:silent-citer#0");
    expect(citer?.signals).toMatchObject({ proximity: 1, symbol: 1 });
    expect(retrieveWikiCandidates("lexical", corpus, "Where is `acquireSlot` documented?").candidates.map((c) => c.id)).not.toContain("wiki:silent-citer#0");
  });

  it("measures edges by link, parent and cited-file overlap", () => {
    const node = (slug: string, extra: object = {}) => ({ slug, id: slug, parentId: null, links: [], paths: [], ...extra });
    expect(pageEdge(node("a"), node("b", { parentId: "a" }))).toBe(1);
    expect(pageEdge(node("a", { links: ["b"] }), node("b"))).toBe(1);
    expect(pageEdge(node("a", { paths: ["x", "y"] }), node("b", { paths: ["x", "z"] }))).toBeCloseTo(1 / 3);
    expect(pageEdge(node("a", { paths: ["x", "y", "z", "w", "v", "u"] }), node("b", { paths: ["x"] }))).toBe(0);
  });
});

describe("hybrid", () => {
  describe("fusion", () => {
    // Four equal lexical matches, ranked alphabetically by the id tie-break,
    // and three sections that share no term with the question.
    const fused: WikiCorpus = {
      digest: "fused",
      sections: [
        section("alpha", "the pool"),
        section("bravo", "the pool"),
        section("charlie", "the pool"),
        section("delta", "the pool"),
        section("echo", "unrelated prose"),
        section("foxtrot", "unrelated prose"),
        section("golf", "unrelated prose"),
      ],
    };
    const embedder = fixedSimilarity({
      alpha: 0.6,
      bravo: 0.3,
      charlie: 0.2,
      delta: 0.9,
      echo: SEMANTIC_FLOOR / 2,
      foxtrot: 0.5,
      golf: SEMANTIC_FLOOR,
    });
    const ids = (strategy: "lexical" | "hybrid", cap?: number) =>
      retrieveWikiCandidates(strategy, fused, "pool", { cap, embedder, indexCache: new Map() }).candidates.map(
        (c) => c.id.replace(/^wiki:|#0$/g, ""),
      );

    it("orders the pool by reciprocal-rank fusion of the lexical and semantic ranks", () => {
      // delta: lexical rank 4, semantic rank 1, so 1/64 + 1/61 beats bravo's 1/62 + 1/64.
      expect(ids("hybrid")).toEqual(["alpha", "delta", "bravo", "charlie", "foxtrot", "golf"]);
    });

    it("lets strong similarity carry a weak lexical match over the cap, where lexical alone cuts it", () => {
      expect(ids("lexical", 2)).toEqual(["alpha", "bravo"]);
      expect(ids("hybrid", 2)).toEqual(["alpha", "delta"]);
    });

    it("admits a section with no lexical match only at or above the similarity floor", () => {
      const hybrid = ids("hybrid");
      expect(hybrid).toContain("golf");
      expect(hybrid).not.toContain("echo");
    });
  });

  it("keeps an unrelated section out of the pool under the shipped embedder", () => {
    const ids = retrieveWikiCandidates("hybrid", corpus, question, { indexCache: new Map() }).candidates.map((c) => c.id);
    expect(ids).not.toContain("wiki:mermaid#0");
  });

  it("normalizes semantic similarity so the best section scores 1", () => {
    const { candidates } = retrieveWikiCandidates("hybrid", corpus, question, { indexCache: new Map() });
    const semantic = candidates.map((c) => c.signals.semantic ?? 0);
    expect(Math.max(...semantic)).toBe(1);
    expect(semantic.every((value) => value >= 0 && value <= 1)).toBe(true);
  });

  it("reaches a section by morphology that lexical matching misses", () => {
    const lexical = retrieveWikiCandidates("lexical", corpus, "concurrent limiting").candidates.map((c) => c.id);
    const hybrid = retrieveWikiCandidates("hybrid", corpus, "concurrent limiting", { indexCache: new Map() }).candidates.map((c) => c.id);
    expect(lexical).not.toContain("wiki:concurrency-notes#0");
    expect(hybrid).toContain("wiki:concurrency-notes#0");
  });

  it("reuses an index only for the same content digest and embedder version", () => {
    const cache: SemanticIndexCache = new Map();
    expect(semanticIndex(corpus, HASHED_SUBWORD_EMBEDDER, cache).built).toBe(true);
    expect(semanticIndex(corpus, HASHED_SUBWORD_EMBEDDER, cache).built).toBe(false);
    // A changed wiki is a different digest: the stale index is never read.
    expect(semanticIndex({ ...corpus, digest: "d2" }, HASHED_SUBWORD_EMBEDDER, cache).built).toBe(true);
    expect(semanticIndex(corpus, { ...HASHED_SUBWORD_EMBEDDER, version: 2 }, cache).built).toBe(true);
  });

  it("keeps at most INDEX_CACHE_MAX indexes, evicting the least recently used", () => {
    const cache: SemanticIndexCache = new LruMap(INDEX_CACHE_MAX);
    const at = (digest: string) => semanticIndex({ ...corpus, digest }, HASHED_SUBWORD_EMBEDDER, cache).built;
    for (let i = 1; i <= INDEX_CACHE_MAX; i += 1) expect(at(`d${i}`)).toBe(true);
    // Reusing d1 makes d2 the least recently used, so a new digest evicts d2.
    expect(at("d1")).toBe(false);
    expect(at("new")).toBe(true);
    expect(cache.size).toBe(INDEX_CACHE_MAX);
    expect(at("d1")).toBe(false);
    expect(at("d2")).toBe(true);
    expect(cache.size).toBe(INDEX_CACHE_MAX);
  });

  it("records the index it used, and keeps cache warmth out of the pack's identity", () => {
    const cache: SemanticIndexCache = new Map();
    const cold = retrieveWikiCandidates("hybrid", corpus, question, { indexCache: cache });
    const warm = retrieveWikiCandidates("hybrid", corpus, question, { indexCache: cache });
    expect(cold.retrieval.index).toEqual({ model: "hashed-subword", modelVersion: 1, digest: "d1" });
    expect(cold.retrieval.fallback).toBeUndefined();
    expect([cold.indexBuilt, warm.indexBuilt]).toEqual([true, false]);
    const pack = (outcome: typeof cold) =>
      selectEvidencePack({
        task: { workflow: "qa", query: question },
        revision: { sha: null },
        retrieval: outcome.retrieval,
        candidates: outcome.candidates,
      }).packId;
    expect(pack(warm)).toBe(pack(cold));
  });

  it("falls back to lexical when the embedder fails", () => {
    const failing: Embedder = {
      ...HASHED_SUBWORD_EMBEDDER,
      fit: () => {
        throw new Error("model unavailable");
      },
    };
    const outcome = retrieveWikiCandidates("hybrid", corpus, question, { embedder: failing, indexCache: new Map() });
    const lexical = retrieveWikiCandidates("lexical", corpus, question);
    expect(outcome.retrieval.fallback).toBe("semantic-failed");
    expect(outcome.candidates.map((c) => c.id)).toEqual(lexical.candidates.map((c) => c.id));
    expect(outcome.candidates[0].provenance).toBe("wiki-hybrid");
  });

  it("falls back to lexical when every similarity is zero", () => {
    const empty: Embedder = {
      ...HASHED_SUBWORD_EMBEDDER,
      model: "empty",
      fit: (texts) => ({
        vectors: texts.map(() => new Float64Array(4)),
        embed: () => new Float64Array(4),
      }),
    };
    const outcome = retrieveWikiCandidates("hybrid", corpus, question, { embedder: empty, indexCache: new Map() });
    expect(outcome.retrieval.fallback).toBe("semantic-empty");
    expect(outcome.retrieval.index?.model).toBe("empty");
  });
});

describe("reranked", () => {
  it("normalizes rerank scores to [0, 1] with the best at 1", () => {
    const { candidates } = retrieveWikiCandidates("reranked", corpus, question);
    const scores = candidates.map((c) => c.signals.rerank ?? 0);
    expect(Math.max(...scores)).toBe(1);
    expect(scores.every((value) => value >= 0 && value <= 1)).toBe(true);
  });

  // Every section of each pool below has the same length and the same counts
  // and document frequencies of query terms, so BM25 ties and only term
  // adjacency can separate the scores.
  it("rewards adjacent query terms", () => {
    const pool = [section("a", "pool full of waiters"), section("b", "full waiters in a pool")];
    const [adjacent, apart] = rerankScores(pool, pool, "pool full");
    expect(adjacent).toBeGreaterThan(apart);
  });

  it("counts a pair as adjacent across stop words, but not across other content", () => {
    const apartPool = [
      section("adjacent", "evidence pack gathered modules"),
      section("apart", "evidence gathered modules pack"),
      section("reversed", "pack gathered modules evidence"),
    ];
    const [adjacent, apart, reversed] = rerankScores(apartPool, apartPool, "evidence pack");
    expect(adjacent).toBeGreaterThan(apart);
    expect(apart).toBe(reversed);

    const stopPool = [section("of-the", "evidence of the pack"), section("swapped", "pack of the evidence")];
    const [ofThe, swapped] = rerankScores(stopPool, stopPool, "evidence pack");
    expect(ofThe).toBeGreaterThan(swapped);
  });

  it("pairs the question's terms in its own order, repeats included", () => {
    // Content terms: evidence pack budget evidence selection. "budget
    // selection" is not a pair of the question; "evidence selection" is.
    const pool = [section("budget", "the budget selection step"), section("evidence", "the evidence selection step")];
    const [budget, evidence] = rerankScores(pool, pool, "evidence pack budget and evidence selection");
    expect(evidence).toBeGreaterThan(budget);
  });
});

describe("comparability", () => {
  it("feeds the same selection: equal candidates give equal packs whatever the strategy name", () => {
    const { candidates } = retrieveWikiCandidates("lexical", corpus, question);
    const pack = (strategy: string) =>
      selectEvidencePack({
        task: { workflow: "qa", query: question },
        revision: { sha: null },
        retrieval: { strategy, scanned: 1, cap: 1 },
        candidates,
        config: { budgetTokens: 100 },
      });
    expect(pack("a").items).toEqual(pack("b").items);
    expect(pack("a").packId).not.toBe(pack("b").packId);
  });
});
