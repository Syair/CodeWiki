import { describe, expect, it } from "vitest";
import {
  askQualityGate,
  askRoutingEnabled,
  awaitsRetrieval,
  decideAskRoute,
  FROZEN_ASK_CONFIGURATION,
  ROUTED_ASK_CONFIGURATION,
  type AskRoutingInput,
  type AskRoutingPolicy,
} from "./ask-routing";

const POLICY: AskRoutingPolicy = {
  routedKinds: ["locate"],
  maxQuestionChars: 200,
  maxTranscriptTurns: 0,
  minTopScore: 0.5,
  minMargin: 0.1,
  minConfidence: 0.6,
};

const LOCATE = "Where is the parent-cycle check of the navigation forest implemented?";

function input(overrides: Partial<AskRoutingInput> = {}): AskRoutingInput {
  return {
    question: LOCATE,
    transcriptTurns: 0,
    agent: { ...FROZEN_ASK_CONFIGURATION },
    retrieval: [
      { page: "routing-map", score: 0.8 },
      { page: "forest", score: 0.5 },
    ],
    enabled: true,
    ...overrides,
  };
}

/** The question's kinds and identifiers, as the decision reports them. */
function classified(question: string) {
  const { kinds, identifiers } = decideAskRoute(input({ question }), POLICY).features;
  return { kinds, identifiers };
}

describe("question classification", () => {
  it("reads each kind from the question's own words", () => {
    expect(classified(LOCATE)).toEqual({ kinds: ["locate"], identifiers: 0 });
    expect(classified("Which function ranks the related Pages?").kinds).toEqual(["locate"]);
    expect(classified("What does `shouldCategorize` require by default?")).toEqual({
      kinds: ["symbol"],
      identifiers: 1,
    });
    expect(classified("What happens when the pool is full?").kinds).toEqual(["behavior"]);
  });

  it("reports every kind a compound question carries", () => {
    expect(classified("What does `freshnessVerdict` recommend, and why?").kinds).toEqual(["behavior", "symbol"]);
    expect(classified("Tell me about the wiki.").kinds).toEqual([]);
    expect(classified("Where is `refreshPage` defined, and what does it return?").kinds).toEqual([
      "locate",
      "symbol",
    ]);
    expect(
      classified(
        "Which function calls `planImpact`, and what does `selectEvidencePack` return when the budget is zero?",
      ).kinds,
    ).toEqual(["locate", "symbol"]);
  });

  it("keeps a locate question that only names the code it looks for as locate", () => {
    expect(classified("Where is the check in `save_page`?")).toEqual({ kinds: ["locate"], identifiers: 1 });
    // The study's locate questions, which name code and ask what it compares,
    // not what it does or returns.
    for (const question of [
      "Find related returns existing Pages to both the reader's selection toolbar and the MCP `find_related` tool. Which function does the actual ranking of those Pages for both callers (not the I/O wrapper they share), and what does it compare the query against?",
      "After a structural change to the wiki (such as a merge, re-parent or discard) is committed, where are navigation-forest invariants such as parent cycles and Category-tier violations checked, and does the MCP `get_routing_map` read path re-validate them?",
      "Where does an Area-scoped Planning run get the set of source files that belong to the Area, and is that set read from `.codewiki/.clusters.json`?",
      "When an expansion (`expandConcept`) and an MCP `save_page` create race to write a Page for the same concept, where is the duplicate check that actually prevents two Pages from being written?",
    ]) {
      expect(classified(question).kinds).toEqual(["locate"]);
    }
  });

  it("counts identifiers once each, backticked or shaped like code", () => {
    expect(classified("Does `waitForReady` call waitForReady() or loadOrBuildRoutingMap?").identifiers).toBe(2);
    expect(classified("Is it run() or `stop()`?").identifiers).toBe(2);
    expect(classified("What is MAX_TOOL_ROUNDS?").identifiers).toBe(1);
  });
});

describe("decideAskRoute", () => {
  it("routes a single-kind question in a routed class with concentrated retrieval", () => {
    const decision = decideAskRoute(input(), POLICY);
    expect(decision).toMatchObject({
      version: 2,
      route: "routed",
      configuration: ROUTED_ASK_CONFIGURATION,
      reasons: ["eligible"],
    });
    expect(decision.confidence).toBeGreaterThanOrEqual(POLICY.minConfidence);
    expect(decision.features).toEqual({
      questionChars: LOCATE.length,
      transcriptTurns: 0,
      kinds: ["locate"],
      identifiers: 0,
      topScore: 0.8,
      margin: 0.3,
    });
  });

  it("keeps the caller's configuration, and names every reason, when it falls back", () => {
    const decision = decideAskRoute(
      input({ question: `${"Why ".repeat(60)}does it fail?`, transcriptTurns: 2, retrieval: null }),
      POLICY,
    );
    expect(decision.route).toBe("fallback");
    expect(decision.configuration).toEqual(FROZEN_ASK_CONFIGURATION);
    // No pack is built once another rule keeps the question, so its absence is not a reason.
    expect(decision.reasons).toEqual(["follow-up", "long-question", "kind-not-routed"]);
    expect(decision.confidence).toBe(0);
    expect(awaitsRetrieval(decision)).toBe(false);
  });

  it("names a missing retrieval only when it is the rule that decides", () => {
    const decision = decideAskRoute(input({ retrieval: null }), POLICY);
    expect(decision.reasons).toEqual(["no-retrieval"]);
    expect(awaitsRetrieval(decision)).toBe(true);
    expect(awaitsRetrieval(decideAskRoute(input({ retrieval: null, transcriptTurns: 1 }), POLICY))).toBe(false);
    expect(awaitsRetrieval(decideAskRoute(input(), POLICY))).toBe(false);
  });

  it("sends ambiguous and unclassified questions to the fallback", () => {
    expect(decideAskRoute(input({ question: "Where is `x` checked, and why?" }), POLICY).reasons).toEqual(["mixed-kinds"]);
    expect(decideAskRoute(input({ question: "Tell me about the forest." }), POLICY).reasons).toEqual(["no-kind"]);
    expect(
      decideAskRoute(input({ question: "Where is `refreshPage` defined, and what does it return?" }), POLICY).reasons,
    ).toEqual(["mixed-kinds"]);
  });

  it("routes only the frozen configuration, with its effort left to the provider default", () => {
    expect(decideAskRoute(input({ agent: { ...FROZEN_ASK_CONFIGURATION, effort: null } }), POLICY).route).toBe("routed");
    for (const agent of [
      { ...FROZEN_ASK_CONFIGURATION, effort: "max" },
      { agentId: "claude", model: "opus", effort: "high" },
    ]) {
      const decision = decideAskRoute(input({ agent }), POLICY);
      expect(decision.reasons).toEqual(["agent-not-frozen"]);
      expect(decision.configuration).toEqual(agent);
    }
  });

  it("holds each retrieval threshold at its boundary", () => {
    const at = decideAskRoute(input({ retrieval: [{ page: "a", score: 0.5 }, { page: "b", score: 0.4 }] }), POLICY);
    expect(at.route).toBe("routed");
    const below = decideAskRoute(input({ retrieval: [{ page: "a", score: 0.499 }, { page: "b", score: 0.1 }] }), POLICY);
    expect(below.reasons).toEqual(["weak-retrieval"]);
    const close = decideAskRoute(input({ retrieval: [{ page: "a", score: 0.9 }, { page: "b", score: 0.81 }] }), POLICY);
    expect(close.reasons).toEqual(["weak-retrieval"]);
  });

  it("falls back on low confidence under the default policy, even when both retrieval floors hold", () => {
    const at = (top: number, next: number) =>
      decideAskRoute(input({ retrieval: [{ page: "a", score: top }, { page: "b", score: next }] }));
    // Both floors clear (0.75 >= 0.7, lead 0.11 >= 0.1), but only just.
    const barely = at(0.75, 0.64);
    expect(barely.reasons).toEqual(["low-confidence"]);
    expect(barely.confidence).toBeCloseTo(0.703, 3);
    // The floors themselves give the lowest confidence any routable question can have.
    expect(at(0.7, 0.6)).toMatchObject({ reasons: ["low-confidence"], confidence: 0.6875 });
    // At the 0.72 floor and above, it routes.
    expect(at(0.84, 0.728)).toMatchObject({ route: "routed", confidence: 0.72 });
    expect(at(0.84, 0.72)).toMatchObject({ route: "routed", confidence: 0.725 });
  });

  it("keeps confidence finite under zero thresholds", () => {
    const decision = decideAskRoute(
      input({ retrieval: [{ page: "a", score: 0 }] }),
      { ...POLICY, minTopScore: 0, minMargin: 0, minConfidence: 0 },
    );
    expect(Number.isFinite(decision.confidence)).toBe(true);
    expect(decision.confidence).toBeGreaterThanOrEqual(0);
    expect(decision.confidence).toBeLessThanOrEqual(1);
  });

  it("does nothing when disabled", () => {
    const decision = decideAskRoute(input({ enabled: false }), POLICY);
    expect(decision.route).toBe("fallback");
    expect(decision.reasons).toContain("routing-off");
  });

  it("is deterministic, and the default policy routes no question without retrieval", () => {
    expect(JSON.stringify(decideAskRoute(input(), POLICY))).toBe(JSON.stringify(decideAskRoute(input(), POLICY)));
    expect(decideAskRoute(input({ retrieval: null })).route).toBe("fallback");
    // Nor a follow-up: the default policy routes first turns only.
    expect(decideAskRoute(input({ transcriptTurns: 1 })).reasons).toContain("follow-up");
  });
});

describe("askQualityGate", () => {
  it("passes a grounded answer and names what a failing one lacks", () => {
    expect(askQualityGate({ pages: [{}], quotes: [{ verified: true }] })).toBeNull();
    expect(askQualityGate({ pages: [{}], quotes: [] })).toBeNull();
    expect(askQualityGate({ pages: [], quotes: [] })).toBe("no-page");
    expect(askQualityGate({ pages: [{}], quotes: [{ verified: true }, { verified: false }] })).toBe("unverified-quote");
  });
});

describe("askRoutingEnabled", () => {
  it("is off unless CODEWIKI_ASK_ROUTING=on", () => {
    expect(askRoutingEnabled({})).toBe(false);
    expect(askRoutingEnabled({ CODEWIKI_ASK_ROUTING: "on" })).toBe(true);
    expect(askRoutingEnabled({ CODEWIKI_ASK_ROUTING: "off" })).toBe(false);
  });

  it("routes by default only a single-kind locate question with concentrated retrieval", () => {
    const base = {
      transcriptTurns: 0,
      agent: { ...FROZEN_ASK_CONFIGURATION },
      retrieval: [
        { page: "a", score: 0.9 },
        { page: "b", score: 0.6 },
      ],
      enabled: true,
    };
    expect(decideAskRoute({ ...base, question: LOCATE }).route).toBe("routed");
    expect(decideAskRoute({ ...base, question: "What does `shouldCategorize` require?" }).reasons).toEqual(["kind-not-routed"]);
    expect(
      decideAskRoute({ ...base, question: LOCATE, retrieval: [{ page: "a", score: 0.69 }] }).reasons,
    ).toEqual(["weak-retrieval"]);
  });
});
