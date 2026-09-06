import { describe, expect, it } from "vitest";

import {
  compareSets,
  scoreDiff,
  scoreFlow,
  scoreQa,
  scoreToolRetrieval,
} from "./scorers";
import type {
  DiffCase,
  FlowCase,
  GoldSymbolRef,
  QaCase,
} from "./types";

const symbolKey = (r: GoldSymbolRef) => `${r.path}::${r.symbol}`;

describe("compareSets", () => {
  it("scores the worked example from the design spec", () => {
    // 6 gold symbols, agent produced 5, 4 of them hits.
    const gold = {
      required: [
        { path: "capacity.ts", symbol: "acquireAgentCapacity" },
        { path: "capacity.ts", symbol: "dispatch" },
        { path: "capacity.ts", symbol: "poolFor" },
        { path: "capacity.ts", symbol: "capacityLimitedAgent" },
        { path: "capacity.ts", symbol: "configuredAgentCapacity" },
        { path: "resolve.ts", symbol: "bounded" },
      ],
      acceptable: [],
    };
    const produced = [
      { path: "capacity.ts", symbol: "acquireAgentCapacity" },
      { path: "capacity.ts", symbol: "dispatch" },
      { path: "capacity.ts", symbol: "poolFor" },
      { path: "capacity.ts", symbol: "capacityLimitedAgent" },
      { path: "agent.ts", symbol: "createCliAgent" },
    ];

    const r = compareSets(produced, gold, symbolKey);

    expect(r.hits).toBe(4);
    expect(r.extras).toBe(1);
    expect(r.recall).toBeCloseTo(4 / 6, 6);
    expect(r.precision).toBeCloseTo(4 / 5, 6);
    expect(r.f1).toBeCloseTo(0.7272727, 5);
    expect(r.strict).toBe(false);
  });

  it("is strict only when required is covered and nothing extra appears", () => {
    const gold = { required: ["a", "b"], acceptable: [] };
    expect(compareSets(["a", "b"], gold, (s) => s).strict).toBe(true);
    expect(compareSets(["a"], gold, (s) => s).strict).toBe(false);
    expect(compareSets(["a", "b", "c"], gold, (s) => s).strict).toBe(false);
  });

  it("treats acceptable items as neither credit nor penalty", () => {
    const gold = { required: ["a"], acceptable: ["b"] };
    const r = compareSets(["a", "b"], gold, (s) => s);

    expect(r.hits).toBe(1);
    expect(r.extras).toBe(0);
    expect(r.recall).toBe(1);
    expect(r.precision).toBe(1);
    // An acceptable hit must not let a missing required item pass.
    expect(r.strict).toBe(true);
    expect(compareSets(["b"], gold, (s) => s).strict).toBe(false);
  });

  it("collapses duplicates in the produced set", () => {
    const gold = { required: ["a"], acceptable: [] };
    const r = compareSets(["a", "a", "a"], gold, (s) => s);

    expect(r.hits).toBe(1);
    expect(r.precision).toBe(1);
    expect(r.strict).toBe(true);
  });

  it("keeps precision meaningful when required is empty", () => {
    const gold = { required: [], acceptable: [] as string[] };

    expect(compareSets([], gold, (s: string) => s).recall).toBe(1);
    expect(compareSets(["x"], gold, (s: string) => s).precision).toBe(0);
    expect(compareSets(["x"], gold, (s: string) => s).strict).toBe(false);
  });

  it("reports zeroes rather than NaN when nothing was produced", () => {
    const gold = { required: ["a"], acceptable: [] };
    const r = compareSets([], gold, (s) => s);

    expect(r.recall).toBe(0);
    expect(r.precision).toBe(0);
    expect(r.f1).toBe(0);
  });
});

describe("scoreToolRetrieval", () => {
  const goldFiles = ["src/lib/agents/capacity.ts", "src/lib/agents/resolve.ts"];
  const readSequence = [
    "src/lib/agents/agent.ts",
    "src/lib/agents/capacity.ts", // first gold hit, rank 2
    "src/lib/agents/detect.ts",
    "src/lib/agents/resolve.ts",
    "src/lib/agents/deepseek.ts",
  ];

  it("scores the worked example from the design spec", () => {
    const r = scoreToolRetrieval(readSequence, goldFiles);

    expect(r.recallAt3).toBeCloseTo(0.5, 6);
    expect(r.recallAt5).toBeCloseTo(1, 6);
    expect(r.reciprocalRank).toBeCloseTo(0.5, 6);
  });

  it("gives reciprocalRank 0 when no gold file was ever read", () => {
    const r = scoreToolRetrieval(["a.ts", "b.ts"], goldFiles);

    expect(r.reciprocalRank).toBe(0);
    expect(r.recallAt3).toBe(0);
    expect(r.recallAt5).toBe(0);
  });

  it("counts a gold file read at rank 1 as a full reciprocal rank", () => {
    expect(scoreToolRetrieval(goldFiles, goldFiles).reciprocalRank).toBe(1);
  });

  it("is vacuous when there is no gold to find", () => {
    const r = scoreToolRetrieval(["a.ts"], []);

    expect(r.recallAt3).toBe(1);
    expect(r.recallAt5).toBe(1);
    expect(r.reciprocalRank).toBe(0);
  });
});

/* ------------------------------------------------------------------ */

const qaCase: QaCase = {
  id: "qa-agent-capacity",
  workflow: "qa",
  sets: ["smoke"],
  question: "How does the Agent capacity pool throttle?",
  gold: { pages: { required: ["PAGE_A"], acceptable: ["PAGE_B"] } },
};

describe("scoreQa", () => {
  it("succeeds on a strict page match with every quote verified", () => {
    const v = scoreQa(qaCase, {
      pages: ["PAGE_A"],
      quotesVerified: 3,
      quotesTotal: 3,
      degraded: false,
    });

    expect(v.success).toBe(true);
    expect(v.scores.recall).toBe(1);
    expect(v.notes.unverifiedQuotes).toBe(0);
  });

  it("fails when a quote could not be verified, however good the page set", () => {
    const v = scoreQa(qaCase, {
      pages: ["PAGE_A"],
      quotesVerified: 2,
      quotesTotal: 3,
      degraded: false,
    });

    expect(v.success).toBe(false);
    // The page set was still perfect — scores and success answer different questions.
    expect(v.scores.recall).toBe(1);
    expect(v.notes.unverifiedQuotes).toBe(1);
  });

  it("records the degraded flag so a no-tool-channel run is never compared blind", () => {
    const v = scoreQa(qaCase, {
      pages: ["PAGE_A"],
      quotesVerified: 1,
      quotesTotal: 1,
      degraded: true,
    });

    expect(v.notes.degraded).toBe(true);
  });

  it("fails on an extra page outside required ∪ acceptable", () => {
    const v = scoreQa(qaCase, {
      pages: ["PAGE_A", "PAGE_Z"],
      quotesVerified: 1,
      quotesTotal: 1,
      degraded: false,
    });

    expect(v.success).toBe(false);
    expect(v.scores.precision).toBeLessThan(1);
  });
});

/* ------------------------------------------------------------------ */

const flowCase: FlowCase = {
  id: "flow-agent-capacity-pool",
  workflow: "flow",
  sets: ["smoke"],
  topic: "Agent capacity pool",
  gold: {
    references: {
      required: [{ path: "src/lib/agents/capacity.ts", symbol: "poolFor" }],
      acceptable: [{ path: "src/lib/agents/resolve.ts", symbol: "bounded" }],
    },
  },
};

describe("scoreFlow", () => {
  const perfect = {
    references: [{ path: "src/lib/agents/capacity.ts", symbol: "poolFor" }],
    validationPassed: true,
    validationAttempt: 1 as const,
    allReferencesResolvable: true,
  };

  it("succeeds when validation passed and the reference set matches strictly", () => {
    const v = scoreFlow(flowCase, perfect);

    expect(v.success).toBe(true);
    expect(v.notes.validationAttempt).toBe(1);
  });

  it("fails when validation did not pass, whatever the references scored", () => {
    const v = scoreFlow(flowCase, { ...perfect, validationPassed: false });

    expect(v.success).toBe(false);
    expect(v.scores.recall).toBe(1);
  });

  it("fails when a reference cannot be resolved", () => {
    const v = scoreFlow(flowCase, { ...perfect, allReferencesResolvable: false });

    expect(v.success).toBe(false);
  });

  it("counts a page that passed on the retry as a success, but records the attempt", () => {
    const v = scoreFlow(flowCase, { ...perfect, validationAttempt: 2 });

    expect(v.success).toBe(true);
    expect(v.notes.validationAttempt).toBe(2);
  });
});

/* ------------------------------------------------------------------ */

const diffCase: DiffCase = {
  id: "diff-run-ownership",
  workflow: "diff",
  sets: ["blessed"],
  shaBefore: "6eb72ca",
  shaAfter: "c9fe37e",
  gold: {
    affectedPages: ["PAGE_A", "PAGE_B"],
    referencesAfter: {
      mustContain: [{ path: "src/lib/wiki/run.ts", symbol: "claimRun" }],
      mustNotContain: [{ path: "src/lib/wiki/run.ts", symbol: "legacyClaim" }],
    },
  },
};

describe("scoreDiff", () => {
  const flaggedBoth = ["PAGE_A", "PAGE_B"];
  const goodRefs = [{ path: "src/lib/wiki/run.ts", symbol: "claimRun" }];

  it("succeeds on an exact flag set with the reference conditions met", () => {
    const v = scoreDiff(diffCase, {
      flaggedPages: flaggedBoth,
      referencesAfter: goodRefs,
    });

    expect(v.success).toBe(true);
    expect(v.notes.falsePositivePages).toBe(0);
  });

  it("still succeeds when extra pages were flagged — staleness is the worse failure", () => {
    const v = scoreDiff(diffCase, {
      flaggedPages: [...flaggedBoth, "PAGE_EXTRA"],
      referencesAfter: goodRefs,
    });

    expect(v.success).toBe(true);
    expect(v.notes.falsePositivePages).toBe(1);
    // The cost stays visible even though it did not fail the case.
    expect(v.scores.precision).toBeLessThan(1);
  });

  it("fails when a gold-affected page was missed", () => {
    const v = scoreDiff(diffCase, {
      flaggedPages: ["PAGE_A"],
      referencesAfter: goodRefs,
    });

    expect(v.success).toBe(false);
    expect(v.scores.recall).toBeCloseTo(0.5, 6);
  });

  it("fails when a required new reference is absent", () => {
    const v = scoreDiff(diffCase, {
      flaggedPages: flaggedBoth,
      referencesAfter: [],
    });

    expect(v.success).toBe(false);
  });

  it("fails when a deleted reference survived the refresh", () => {
    const v = scoreDiff(diffCase, {
      flaggedPages: flaggedBoth,
      referencesAfter: [
        ...goodRefs,
        { path: "src/lib/wiki/run.ts", symbol: "legacyClaim" },
      ],
    });

    expect(v.success).toBe(false);
  });
});
