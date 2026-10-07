import { describe, expect, it } from "vitest";
import { selectEvidencePack } from "./pack";
import {
  HASHED_SUBWORD_EMBEDDER,
  RETRIEVAL_STRATEGIES,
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

  it("rewards adjacent query terms", () => {
    const pool = [section("a", "pool full of waiters"), section("b", "full waiters in a pool")];
    const [adjacent, apart] = rerankScores(pool, pool, "pool full");
    expect(adjacent).toBeGreaterThan(apart);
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
