import { describe, expect, it } from "vitest";
import {
  askQualityGate,
  askRoutingEnabled,
  classifyQuestion,
  decideAskRoute,
  DEFAULT_ASK_ROUTING_POLICY,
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

describe("classifyQuestion", () => {
  it("reads each kind from the question's own words", () => {
    expect(classifyQuestion(LOCATE)).toEqual({ kinds: ["locate"], identifiers: 0 });
    expect(classifyQuestion("Which function ranks the related Pages?").kinds).toEqual(["locate"]);
    expect(classifyQuestion("What does `shouldCategorize` require by default?")).toEqual({
      kinds: ["symbol"],
      identifiers: 1,
    });
    expect(classifyQuestion("What happens when the pool is full?").kinds).toEqual(["behavior"]);
  });

  it("reports every kind a compound question carries", () => {
    expect(classifyQuestion("What does `freshnessVerdict` recommend, and why?").kinds).toEqual(["behavior", "symbol"]);
    expect(classifyQuestion("Tell me about the wiki.").kinds).toEqual([]);
  });

  it("counts identifiers once each, backticked or shaped like code", () => {
    expect(classifyQuestion("Does `waitForReady` call waitForReady() or loadOrBuildRoutingMap?").identifiers).toBe(2);
    expect(classifyQuestion("Is it run() or `stop()`?").identifiers).toBe(2);
    expect(classifyQuestion("What is MAX_TOOL_ROUNDS?").identifiers).toBe(1);
  });
});

describe("decideAskRoute", () => {
  it("routes a single-kind question in a routed class with concentrated retrieval", () => {
    const decision = decideAskRoute(input(), POLICY);
    expect(decision).toMatchObject({
      version: 1,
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
    expect(decision.reasons).toEqual(["follow-up", "long-question", "kind-not-routed", "no-retrieval"]);
    expect(decision.confidence).toBe(0);
  });

  it("sends ambiguous and unclassified questions to the fallback", () => {
    expect(decideAskRoute(input({ question: "Where is `x` checked, and why?" }), POLICY).reasons).toEqual(["mixed-kinds"]);
    expect(decideAskRoute(input({ question: "Tell me about the forest." }), POLICY).reasons).toEqual(["no-kind"]);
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

  it("falls back on low confidence when every rule holds", () => {
    const decision = decideAskRoute(input(), { ...POLICY, minConfidence: 0.99 });
    expect(decision.reasons).toEqual(["low-confidence"]);
    expect(decision.confidence).toBeLessThan(0.99);
    expect(decideAskRoute(input(), { ...POLICY, minConfidence: decision.confidence }).route).toBe("routed");
  });

  it("does nothing when disabled", () => {
    const decision = decideAskRoute(input({ enabled: false }), POLICY);
    expect(decision.route).toBe("fallback");
    expect(decision.reasons).toContain("routing-off");
  });

  it("is deterministic, and the default policy routes no question without retrieval", () => {
    expect(JSON.stringify(decideAskRoute(input(), POLICY))).toBe(JSON.stringify(decideAskRoute(input(), POLICY)));
    expect(decideAskRoute(input({ retrieval: null })).route).toBe("fallback");
    expect(DEFAULT_ASK_ROUTING_POLICY.maxTranscriptTurns).toBe(0);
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
  it("is on unless CODEWIKI_ASK_ROUTING=off", () => {
    expect(askRoutingEnabled({})).toBe(true);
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
