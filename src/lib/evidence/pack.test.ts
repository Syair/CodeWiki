import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVIDENCE_CONFIG,
  compareCandidates,
  evidencePackSummary,
  resolveEvidenceConfig,
  scoreCandidate,
  selectEvidencePack,
  type EvidenceCandidate,
} from "./pack";

const task = { workflow: "qa", query: "how is the pool bounded?" };
const revision = { sha: "a".repeat(40), wiki: "w1" };

function candidate(
  id: string,
  query: number,
  text: string,
  extra: Partial<EvidenceCandidate> = {},
): EvidenceCandidate {
  return {
    id,
    kind: "page-section",
    location: { slug: id.split("#")[0], title: `Title ${id}`, heading: `Heading ${id}` },
    provenance: "test",
    signals: { query },
    text,
    ...extra,
  };
}

/** `tokens` tokens of words at the default 4 characters per token. */
function words(tokens: number): string {
  return "abc ".repeat(tokens);
}

describe("selectEvidencePack", () => {
  it("is byte-stable for identical inputs, whatever the candidate order", () => {
    const candidates = [
      candidate("b#0", 0.8, words(50)),
      candidate("a#0", 0.9, words(50)),
      candidate("c#0", 0.4, words(50)),
    ];
    const one = selectEvidencePack({ task, revision, candidates, config: { budgetTokens: 120 } });
    const two = selectEvidencePack({ task, revision, candidates, config: { budgetTokens: 120 } });
    const shuffled = selectEvidencePack({
      task,
      revision,
      candidates: [candidates[2], candidates[0], candidates[1]],
      config: { budgetTokens: 120 },
    });
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(shuffled.items.map((item) => item.id)).toEqual(one.items.map((item) => item.id));
    expect(shuffled.packId).toBe(one.packId);
  });

  it("orders by score, then kind specificity, then id in code-unit order", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("b#0", 0.5, "tie b"),
        candidate("B#0", 0.5, "tie upper B"),
        candidate("a#0", 0.5, "tie a"),
        candidate("sym", 0.5, "tie symbol", { kind: "symbol-window", location: { path: "x.ts", symbol: "f" } }),
        candidate("top", 0.9, "top"),
      ],
    });
    expect(pack.items.map((item) => item.id)).toEqual(["top", "sym", "B#0", "a#0", "b#0"]);
    expect(pack.items.map((item) => item.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it("never exceeds the budget, and lets a smaller candidate fill the space a large one could not", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("first#0", 0.9, words(60)),
        candidate("huge#0", 0.8, words(500)),
        candidate("small#0", 0.7, words(30)),
      ],
      config: { budgetTokens: 100, overflow: "drop" },
    });
    expect(pack.usedTokens).toBeLessThanOrEqual(100);
    expect(pack.items.map((item) => item.id)).toEqual(["first#0", "small#0"]);
    expect(pack.dropped).toEqual([
      expect.objectContaining({ id: "huge#0", reason: "over-budget", fullTokens: 500 }),
    ]);
  });

  it("truncates one large symbol to the remaining budget at a line break", () => {
    const body = Array.from({ length: 200 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("big", 0.9, body, { kind: "symbol-window", location: { path: "big.ts", symbol: "big" } }),
      ],
      config: { budgetTokens: 200 },
    });
    const [item] = pack.items;
    expect(item.form).toBe("truncated");
    expect(item.tokens).toBeLessThanOrEqual(200);
    expect(item.fullTokens).toBe(995); // 3979 characters at 4 per token
    expect(body.startsWith(item.text)).toBe(true);
    expect(body[item.text.length]).toBe("\n");
    expect(item.reason).toMatch(/truncated \d+→\d+ tokens/);
  });

  it("summarizes under the summary policy, and drops a candidate with no summary", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("long#0", 0.9, words(400), { summary: "A short summary of the long section." }),
        candidate("bare#0", 0.8, words(400)),
      ],
      // The 9-token summary clears this floor; the default 64 would drop it.
      config: { budgetTokens: 100, overflow: "summary", minPartialTokens: 8 },
    });
    expect(pack.items).toEqual([
      expect.objectContaining({ id: "long#0", form: "summary", text: "A short summary of the long section." }),
    ]);
    expect(pack.dropped).toEqual([expect.objectContaining({ id: "bare#0", reason: "over-budget" })]);
  });

  it("does not include a partial item smaller than minPartialTokens", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [candidate("a#0", 0.9, words(90)), candidate("b#0", 0.8, words(90))],
      config: { budgetTokens: 120, minPartialTokens: 64 },
    });
    expect(pack.items.map((item) => item.id)).toEqual(["a#0"]);
    expect(pack.dropped[0]).toMatchObject({ id: "b#0", reason: "over-budget" });
  });

  it("measures minPartialTokens against the truncated item, not the budget left", () => {
    // 70 tokens remain after a#0, but the cut lands at the paragraph break
    // 38 tokens in, the last line break in the second half of the room.
    const paragraphs = `${"abc ".repeat(37)}abc\n\n${words(200)}`;
    const config = { budgetTokens: 120, minPartialTokens: 64 };
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [candidate("a#0", 0.9, words(50)), candidate("b#0", 0.8, paragraphs)],
      config,
    });
    expect(pack.items.map((item) => [item.id, item.form])).toEqual([["a#0", "full"]]);
    expect(pack.dropped).toEqual([expect.objectContaining({ id: "b#0", reason: "over-budget" })]);

    // The same room with no early break keeps a truncated item above the floor.
    const flowing = selectEvidencePack({
      task,
      revision,
      candidates: [candidate("a#0", 0.9, words(50)), candidate("b#0", 0.8, words(200))],
      config,
    });
    expect(flowing.items[1]).toMatchObject({ id: "b#0", form: "truncated" });
    expect(flowing.items[1].tokens).toBeGreaterThanOrEqual(64);
  });

  it("measures minPartialTokens against the summary, not the budget left", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("a#0", 0.9, words(50)),
        candidate("tiny#0", 0.8, words(400), { summary: "Tiny." }),
        candidate("ample#0", 0.7, words(400), { summary: words(66).trim() }),
      ],
      config: { budgetTokens: 120, minPartialTokens: 64, overflow: "summary" },
    });
    expect(pack.items.map((item) => [item.id, item.form])).toEqual([
      ["a#0", "full"],
      ["ample#0", "summary"],
    ]);
    expect(pack.dropped).toEqual([expect.objectContaining({ id: "tiny#0", reason: "over-budget" })]);
  });

  it("records every exclusion reason", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [
        candidate("a#0", 0.9, "kept"),
        candidate("a#0", 0.9, "a second a#0"),
        candidate("blank#0", 0.9, "   "),
        candidate("weak#0", 0.01, "too weak"),
        candidate("extra#0", 0.5, "past the item cap"),
      ],
      config: { maxItems: 1 },
    });
    expect(pack.items.map((item) => item.id)).toEqual(["a#0"]);
    expect(Object.fromEntries(pack.dropped.map((d) => [d.id, d.reason]))).toEqual({
      "a#0": "duplicate",
      "blank#0": "empty",
      "weak#0": "below-min-score",
      "extra#0": "max-items",
    });
    expect(pack.candidateCount).toBe(5);
  });

  it("changes its id when the repository revision changes, and only its revision", () => {
    const candidates = [candidate("a#0", 0.9, "same text")];
    const before = selectEvidencePack({ task, revision, candidates });
    const after = selectEvidencePack({ task, revision: { ...revision, sha: "b".repeat(40) }, candidates });
    expect(after.packId).not.toBe(before.packId);
    expect(after.items).toEqual(before.items);
  });

  it("explains each item by its strongest weighted signals", () => {
    const pack = selectEvidencePack({
      task,
      revision,
      candidates: [candidate("a#0", 0.6, "text", { signals: { query: 0.6, title: 1, test: 1 } })],
    });
    // test carries no weight by default, so it does not explain the choice.
    expect(pack.items[0].reason).toBe("score 0.41 (query 0.6, title 1); fits whole");
    expect(pack.items[0].signals).toEqual({ query: 0.6, title: 1, test: 1 });
  });

  it("records the configuration it ran with", () => {
    const pack = selectEvidencePack({ task, revision, candidates: [], config: { budgetTokens: 2000 } });
    expect(pack.config).toEqual({ ...DEFAULT_EVIDENCE_CONFIG, budgetTokens: 2000 });
    expect(pack.items).toEqual([]);
    expect(pack.retrieval).toBeNull();
  });

  describe("retrieval record", () => {
    const retrieval = {
      strategy: "s",
      version: 2,
      scanned: 3,
      cap: 1,
      index: { model: "m", modelVersion: 1, digest: "d" },
      fallback: "semantic-empty",
    };
    const candidates = [candidate("a#0", 0.9, "same text")];
    const select = (record: typeof retrieval) => selectEvidencePack({ task, revision, retrieval: record, candidates });

    it("carries the strategy's version, index and fallback into the pack and its trace summary", () => {
      const pack = select(retrieval);
      expect(pack.retrieval).toEqual(retrieval);
      expect(evidencePackSummary(pack).retrieval).toEqual(retrieval);
    });

    it("keeps only the recorded fields, so cache warmth beside them cannot split a pack", () => {
      const warm = select({ ...retrieval, indexBuilt: false } as typeof retrieval);
      const cold = select({ ...retrieval, index: { ...retrieval.index, built: true } } as typeof retrieval);
      expect(warm.retrieval).toEqual(retrieval);
      expect(cold.retrieval).toEqual(retrieval);
      expect(cold.packId).toBe(warm.packId);
      expect(warm.packId).toBe(select(retrieval).packId);
    });

    it("changes the pack's id when any recorded field changes, and nothing else", () => {
      const base = select(retrieval);
      const variants = [
        { ...retrieval, version: 3 },
        { ...retrieval, fallback: "semantic-failed" },
        { ...retrieval, index: { ...retrieval.index, digest: "e" } },
        { ...retrieval, index: { ...retrieval.index, modelVersion: 2 } },
      ];
      for (const variant of variants) {
        const pack = select(variant);
        expect(pack.packId).not.toBe(base.packId);
        expect(pack.items).toEqual(base.items);
      }
    });
  });
});

describe("scoring", () => {
  it("clamps signals to [0, 1] and ignores non-finite ones", () => {
    const weights = resolveEvidenceConfig().weights;
    expect(scoreCandidate({ query: 2, title: Number.NaN }, weights)).toBe(weights.query);
    expect(scoreCandidate({ query: -1 }, weights)).toBe(0);
  });

  it("takes weight overrides signal by signal", () => {
    const config = resolveEvidenceConfig({ weights: { test: 0.3 } as never });
    expect(config.weights.test).toBe(0.3);
    expect(config.weights.query).toBe(DEFAULT_EVIDENCE_CONFIG.weights.query);
  });

  it("compares with a total order", () => {
    const a = { score: 0.5, kind: "page" as const, id: "a" };
    expect(compareCandidates(a, { ...a })).toBe(0);
    expect(compareCandidates(a, { ...a, score: 0.6 })).toBeGreaterThan(0);
  });
});

describe("truncation of an item larger than the room left", () => {
  /** The one item a `budgetTokens` pack keeps of `text`, with no partial floor. */
  const only = (text: string, budgetTokens: number) =>
    selectEvidencePack({
      task,
      revision,
      candidates: [candidate("t#0", 0.9, text)],
      config: { budgetTokens, minPartialTokens: 1 },
    }).items[0];

  it("keeps text that fits unchanged", () => {
    expect(only("short", 10)).toMatchObject({ form: "full", text: "short" });
  });

  it("cuts at a word when no line break is near", () => {
    expect(only("alpha beta gamma delta", 3)).toMatchObject({ form: "truncated", text: "alpha beta" });
  });

  it("hard-cuts text with no break in its second half", () => {
    expect(only("x".repeat(100), 5)).toMatchObject({ form: "truncated", text: "x".repeat(20) });
  });
});

describe("evidencePackSummary", () => {
  it("keeps decisions and identifiers but no evidence text, prose label or query", () => {
    const pack = selectEvidencePack({
      task: { workflow: "qa", query: "secret question text" },
      revision,
      candidates: [candidate("page#0", 0.9, "SOURCE CONTENT"), candidate("page#1", 0.01, "WEAK CONTENT")],
    });
    const summary = JSON.stringify(evidencePackSummary(pack));
    expect(summary).not.toContain("SOURCE CONTENT");
    expect(summary).not.toContain("WEAK CONTENT");
    expect(summary).not.toContain("secret question text");
    expect(summary).not.toContain("Title page");
    expect(summary).not.toContain("Heading page");
    expect(summary).toContain(pack.packId);
    expect(summary).toContain('"slug":"page"');
    expect(summary).toContain("below-min-score");
  });
});
