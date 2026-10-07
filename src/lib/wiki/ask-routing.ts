/**
 * Ask routing (COD-208, ADR-0069): one task class, one cheaper configuration,
 * and one bounded fallback.
 *
 * The decision is made before any invocation, from bounded metadata only:
 * the requested Agent configuration, the transcript depth, the question's
 * shape (its length, its kind cues and the code identifiers it names), and
 * how concentrated the EvidencePack's retrieval is. It is pure and
 * deterministic, it records its reasons and confidence, and it never reads
 * gold. Anything it cannot classify goes to the fallback: the frozen
 * configuration the benchmark baseline runs (COD-205).
 *
 * This is deliberately not a routing framework. It routes one configuration
 * of one Agent for one workflow, and widening it needs its own evidence.
 */

export const ASK_ROUTING_VERSION = 1;

export type AskConfiguration = {
  agentId: string;
  model: string | null;
  effort: string | null;
};

/** The frozen benchmark configuration: the only one routing replaces, and the fallback. */
export const FROZEN_ASK_CONFIGURATION: Readonly<AskConfiguration> = Object.freeze({
  agentId: "deepseek",
  model: "deepseek-v4-flash",
  effort: "high",
});

/** The routed configuration: the same model with thinking off (`none`). */
export const ROUTED_ASK_CONFIGURATION: Readonly<AskConfiguration> = Object.freeze({
  agentId: "deepseek",
  model: "deepseek-v4-flash",
  effort: "none",
});

/**
 * What a question asks for, read from its own words:
 * - `locate`: where something lives ("where is", "which function");
 * - `symbol`: what a named piece of code does or returns;
 * - `behavior`: how or why the system acts ("what happens", "how does").
 */
export type QuestionKind = "locate" | "symbol" | "behavior";

export type AskRoutingPolicy = {
  /** The kinds the evidence showed the routed configuration answers at the floor. */
  routedKinds: readonly QuestionKind[];
  /** A longer question is more likely compound: fallback. */
  maxQuestionChars: number;
  /** A follow-up depends on the conversation; past this many prior turns, fallback. */
  maxTranscriptTurns: number;
  /** The EvidencePack's best Page must score at least this. */
  minTopScore: number;
  /** ...and lead the next Page by at least this, so one Page answers it. */
  minMargin: number;
  /** Below this confidence the decision is fallback, whatever else held. */
  minConfidence: number;
};

/**
 * Calibrated on the 15-question study (`bench/experiments/cod-208-routing.md`,
 * ADR-0069). Only `locate` questions held the floor with thinking off and a
 * pack: 50% success against the frozen configuration's 33%, and fewer
 * unverified quotes. `symbol` and `behavior` questions regressed (67% vs 80%,
 * 56% vs 72%), so they stay on the fallback. Every locate question in the
 * study retrieved its best Page at 0.755 or above, at least 0.14 ahead of
 * the next; the thresholds sit just below that.
 */
export const DEFAULT_ASK_ROUTING_POLICY: Readonly<AskRoutingPolicy> = Object.freeze({
  routedKinds: Object.freeze(["locate"] as QuestionKind[]),
  maxQuestionChars: 320,
  maxTranscriptTurns: 0,
  minTopScore: 0.7,
  minMargin: 0.1,
  minConfidence: 0.6,
});

/**
 * Routing is on unless `CODEWIKI_ASK_ROUTING=off`, which reproduces the
 * pre-routing Ask exactly. It applies only when the caller asked for the
 * frozen configuration in the first place.
 */
export function askRoutingEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.CODEWIKI_ASK_ROUTING !== "off";
}

export type AskRoutingInput = {
  question: string;
  transcriptTurns: number;
  /** The Agent configuration the caller asked for. */
  agent: AskConfiguration;
  /**
   * The EvidencePack's Pages, best first, each at its best item's score. Null
   * when no pack was selected; routing then has no retrieval evidence.
   */
  retrieval: readonly { page: string; score: number }[] | null;
  /** False reproduces the pre-routing behavior exactly. */
  enabled: boolean;
};

export type AskRoutingFeatures = {
  questionChars: number;
  transcriptTurns: number;
  kinds: QuestionKind[];
  identifiers: number;
  topScore: number | null;
  margin: number | null;
};

export type AskRouteReason =
  | "routing-off"
  | "agent-not-frozen"
  | "follow-up"
  | "long-question"
  | "no-kind"
  | "mixed-kinds"
  | "kind-not-routed"
  | "no-retrieval"
  | "weak-retrieval"
  | "low-confidence"
  | "eligible";

export type AskRouteDecision = {
  version: typeof ASK_ROUTING_VERSION;
  route: "routed" | "fallback";
  /** The configuration the first attempt runs. */
  configuration: AskConfiguration;
  /** Every rule that applied, `eligible` alone when routed. */
  reasons: AskRouteReason[];
  /** In [0, 1]: how strongly the features place the question in a routed kind. */
  confidence: number;
  features: AskRoutingFeatures;
};

const LOCATE = /\b(where\s+(is|are|does|do|in)\b|which\s+(function|file|module|method|class|component|helper|route|endpoint|hook|type)s?\b)/i;
const BEHAVIOR = /\b(what\s+happens|how\s+(does|do|is|are|can|should)\b|why\b|what\s+if\b|when\s+(does|do|is)\b)/i;
/** A backticked span, or an identifier no prose word looks like (camelCase, snake_case, a call). */
const IDENTIFIER = /`[^`\n]+`|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Za-z]+_[A-Za-z0-9_]+\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)/g;

/** The question's kind cues and how many code identifiers it names. Pure. */
export function classifyQuestion(question: string): { kinds: QuestionKind[]; identifiers: number } {
  const identifiers = new Set((question.match(IDENTIFIER) ?? []).map((m) => m.replace(/`/g, "").replace(/\(\)$/, ""))).size;
  const kinds: QuestionKind[] = [];
  if (LOCATE.test(question)) kinds.push("locate");
  if (BEHAVIOR.test(question)) kinds.push("behavior");
  if (identifiers > 0 && !kinds.includes("locate")) kinds.push("symbol");
  return { kinds, identifiers };
}

const sameConfiguration = (a: AskConfiguration, b: AskConfiguration) =>
  a.agentId === b.agentId && a.model === b.model && a.effort === b.effort;

/**
 * Decide the first attempt's configuration. Routed only when every rule
 * holds; each rule that fails is a reason, and any reason means fallback.
 */
export function decideAskRoute(
  input: AskRoutingInput,
  policy: AskRoutingPolicy = DEFAULT_ASK_ROUTING_POLICY,
): AskRouteDecision {
  const { kinds, identifiers } = classifyQuestion(input.question);
  const pages = input.retrieval ?? null;
  const topScore = pages && pages.length ? round(pages[0].score) : null;
  const margin = pages && pages.length ? round(pages[0].score - (pages[1]?.score ?? 0)) : null;
  const features: AskRoutingFeatures = {
    questionChars: input.question.length,
    transcriptTurns: input.transcriptTurns,
    kinds,
    identifiers,
    topScore,
    margin,
  };

  const reasons: AskRouteReason[] = [];
  if (!input.enabled) reasons.push("routing-off");
  // The frozen configuration with its effort left to the provider default
  // (thinking on, at high) is the same request.
  const asked = { ...input.agent, effort: input.agent.effort ?? FROZEN_ASK_CONFIGURATION.effort };
  if (!sameConfiguration(asked, FROZEN_ASK_CONFIGURATION)) reasons.push("agent-not-frozen");
  if (input.transcriptTurns > policy.maxTranscriptTurns) reasons.push("follow-up");
  if (input.question.length > policy.maxQuestionChars) reasons.push("long-question");
  if (kinds.length === 0) reasons.push("no-kind");
  else if (kinds.length > 1) reasons.push("mixed-kinds");
  else if (!policy.routedKinds.includes(kinds[0])) reasons.push("kind-not-routed");
  if (topScore === null || margin === null) reasons.push("no-retrieval");
  else if (topScore < policy.minTopScore || margin < policy.minMargin) reasons.push("weak-retrieval");

  const confidence = routeConfidence(features, policy);
  if (reasons.length === 0 && confidence < policy.minConfidence) reasons.push("low-confidence");

  const routed = reasons.length === 0;
  return {
    version: ASK_ROUTING_VERSION,
    route: routed ? "routed" : "fallback",
    configuration: routed ? { ...ROUTED_ASK_CONFIGURATION } : { ...input.agent },
    reasons: routed ? ["eligible"] : reasons,
    confidence,
    features,
  };
}

/**
 * Confidence that one Page answers a single-kind question: half from the
 * kind cue being unmixed, half from retrieval concentration, the best Page's
 * score and its lead each scaled to their thresholds and capped at 1.
 */
function routeConfidence(features: AskRoutingFeatures, policy: AskRoutingPolicy): number {
  if (features.kinds.length !== 1 || features.topScore === null || features.margin === null) return 0;
  const score = Math.min(1, features.topScore / (2 * policy.minTopScore));
  const lead = Math.min(1, features.margin / (4 * Math.max(policy.minMargin, 1e-6)));
  return round(0.5 + 0.25 * score + 0.25 * lead);
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/* ------------------------------------------------------------------ */
/* The bounded fallback                                                */
/* ------------------------------------------------------------------ */

/**
 * Why a routed attempt handed over to the fallback. A cancellation never
 * does: the person who cancelled wants nothing more run.
 */
export type AskFallbackCause = "provider-error" | "capacity" | "malformed" | "quality-gate" | "unavailable";

export type AskAttemptRecord = {
  configuration: AskConfiguration;
  outcome: "answered" | "failed" | "cancelled";
  /** Set when this attempt ended in a way that hands over, or failed outright. */
  cause: AskFallbackCause | null;
  durationMs: number;
};

/** What a trace keeps of one routed Ask turn: no question text, no answer. */
export type AskRoutingRecord = {
  decision: AskRouteDecision;
  /**
   * The EvidencePack the decision read its retrieval from, and the routed
   * attempt answered from: its id, never its evidence.
   */
  packId: string;
  attempts: AskAttemptRecord[];
  /** The cause that started the fallback attempt, or null when none ran. */
  fallback: AskFallbackCause | null;
};

/**
 * The quality gate a routed answer must pass, or the turn falls back: it
 * names at least one Page that resolves, and every quote it gives is
 * verbatim. These are the two things a reader can check, and the two the
 * benchmark's success criterion checks before the gold comparison.
 */
export function askQualityGate(answer: {
  pages: readonly unknown[];
  quotes: readonly { verified: boolean }[];
}): "no-page" | "unverified-quote" | null {
  if (answer.pages.length === 0) return "no-page";
  if (answer.quotes.some((quote) => !quote.verified)) return "unverified-quote";
  return null;
}
