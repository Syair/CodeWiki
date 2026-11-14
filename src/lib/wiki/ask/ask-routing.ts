/**
 * Ask routing (COD-208, ADR-0069): one task class, one cheaper configuration,
 * and one bounded fallback.
 *
 * The decision is made before any invocation, from bounded metadata only:
 * the requested Agent configuration, the transcript depth, the question's
 * shape (its length, its kind cues and the code identifiers it names), and
 * how concentrated the EvidencePack's retrieval is. The retrieval is read
 * last, and only when every other rule held: a turn those rules keep never
 * pays for a pack. It is pure and deterministic, it records its reasons and
 * confidence, and it never reads gold. Anything it cannot classify goes to the fallback: the frozen
 * configuration the benchmark baseline runs (COD-205).
 *
 * This is deliberately not a routing framework. It routes one configuration
 * of one Agent for one workflow, and widening it needs its own evidence.
 */

import { readEnvFlag } from "@/lib/util/fail-closed-env";

/**
 * Bumped whenever the decision function changes, since the policy object does
 * not capture the classifier. v1 is what the COD-208 study and evaluation ran
 * (a 0.6 confidence floor, no symbol-asking cue, `no-retrieval` named beside
 * any other reason); v2 has the 0.72 floor, the symbol-asking cue, and names
 * `no-retrieval` only when it decides (ADR-0069).
 */
export const ASK_ROUTING_VERSION = 2;

export type AskConfiguration = {
  agentId: string;
  model: string | null;
  effort: string | null;
};

/**
 * The frozen benchmark configuration: the only one routing replaces, and the
 * fallback. Its one declaration: the bench's baseline treatment and the Agent
 * excluded from seeding gold are this tuple too.
 */
export const FROZEN_ASK_CONFIGURATION = Object.freeze({
  agentId: "deepseek",
  model: "deepseek-v4-flash",
  effort: "high",
}) satisfies Readonly<AskConfiguration>;

/** The routed configuration: the same model with thinking off (`none`). */
export const ROUTED_ASK_CONFIGURATION: Readonly<AskConfiguration> = Object.freeze({
  ...FROZEN_ASK_CONFIGURATION,
  effort: "none",
});

/**
 * Whether a requested Agent configuration is the frozen one. An effort left
 * unset is the provider default (thinking on, at high), so the same request;
 * a model left unset is not, since it is whatever the Agent defaults to.
 */
export function isFrozenAskConfiguration(requested: {
  agentId: string;
  model?: string | null;
  effort?: string | null;
}): boolean {
  const frozen = FROZEN_ASK_CONFIGURATION;
  return (
    requested.agentId === frozen.agentId &&
    requested.model === frozen.model &&
    (requested.effort ?? frozen.effort) === frozen.effort
  );
}

/**
 * What a question asks for, read from its own words:
 * - `locate`: where something lives ("where is", "which function");
 * - `symbol`: what a named piece of code does or returns;
 * - `behavior`: how or why the system acts ("what happens", "how does").
 *
 * The one list: the benchmark annotates each question with one of these
 * kinds, and `routedKinds` is calibrated on that annotation (ADR-0069).
 */
export const QUESTION_KINDS = ["locate", "symbol", "behavior"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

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
  /**
   * Below this confidence the decision is fallback, whatever else held. A
   * question that clears both retrieval floors already scores at least
   * 0.6875 (see `routeConfidence`), so only a value above that can bind.
   */
  minConfidence: number;
};

/**
 * Calibrated on the 15-question study (`bench/experiments/cod-208-routing.md`,
 * ADR-0069). Only `locate` questions held the floor with thinking off and a
 * pack: 50% success against the frozen configuration's 33%, and fewer
 * unverified quotes. `symbol` and `behavior` questions regressed (67% vs 80%,
 * 56% vs 72%), so they stay on the fallback. Every locate question in the
 * study retrieved its best Page at 0.755 or above, at least 0.14 ahead of
 * the next; the thresholds sit just below that. Those questions' confidence
 * ran 0.737 to 0.861, so the 0.72 floor still routes them while a question
 * that only just clears both retrieval floors (0.75 and 0.11 give 0.703)
 * falls back.
 */
export const DEFAULT_ASK_ROUTING_POLICY: Readonly<AskRoutingPolicy> = Object.freeze({
  routedKinds: Object.freeze(["locate"] as QuestionKind[]),
  maxQuestionChars: 320,
  maxTranscriptTurns: 0,
  minTopScore: 0.7,
  minMargin: 0.1,
  minConfidence: 0.72,
});

/**
 * Routing is off unless `CODEWIKI_ASK_ROUTING=on` (or any on spelling,
 * `readEnvFlag`). On held-out questions it fell below the quality floor and
 * cost the same as the frozen configuration priced cold (COD-215), so it is
 * kept only for further study. It applies only when the caller asked for the
 * frozen configuration in the first place.
 */
export function askRoutingEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return readEnvFlag("CODEWIKI_ASK_ROUTING", env.CODEWIKI_ASK_ROUTING, false);
}

export type AskRoutingInput = {
  question: string;
  transcriptTurns: number;
  /** The Agent configuration the caller asked for. */
  agent: AskConfiguration;
  /**
   * The EvidencePack's Pages, best first, each at its best item's score. Null
   * when no pack was selected, or none was built because another rule
   * already kept the question; routing then has no retrieval evidence.
   */
  retrieval: readonly { page: string; score: number }[] | null;
  /** False reproduces the pre-routing behavior exactly. */
  enabled: boolean;
};

type AskRoutingFeatures = {
  questionChars: number;
  transcriptTurns: number;
  kinds: QuestionKind[];
  identifiers: number;
  topScore: number | null;
  margin: number | null;
};

type AskRouteReason =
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

type AskRouteDecision = {
  version: typeof ASK_ROUTING_VERSION;
  route: "routed" | "fallback";
  /** The configuration the first attempt runs. */
  configuration: AskConfiguration;
  /**
   * Every rule that applied, `eligible` alone when routed. `no-retrieval` is
   * named only when it is the rule that decides: with another reason the
   * pack is never built, so its absence says nothing.
   */
  reasons: AskRouteReason[];
  /**
   * In [0, 1]: how far retrieval concentration clears its floors, for a
   * single-kind question whatever its kind (0 with no kind, mixed kinds or
   * no retrieval). It does not measure the kind itself.
   */
  confidence: number;
  features: AskRoutingFeatures;
};

const LOCATE = /\b(where\s+(is|are|does|do|in)\b|which\s+(function|file|module|method|class|component|helper|route|endpoint|hook|type)s?\b)/i;
const BEHAVIOR = /\b(what\s+happens|how\s+(does|do|is|are|can|should)\b|why\b|what\s+if\b|when\s+(does|do|is)\b)/i;
/** Asking what a piece of code does, returns or requires, within one clause. */
const SYMBOL_ASK = /\bwhat\s+(?:does|do|did|will|would)\b[^?]{0,80}?\b(?:returns?|do|requires?|accepts?|expects?|means?|throws?|yields?)\b/i;
/**
 * A backticked span, or an identifier no prose word looks like (camelCase, snake_case, a call).
 *
 * Deliberately not the EvidencePack's `questionIdentifiers`, which also takes
 * a PascalCase word with a hump ("CodeWiki") and skips backticked spans with
 * spaces and `foo()` calls. The routing rules were calibrated on this
 * detector (ADR-0069); on the bench questions the two disagree on whether a
 * question names code at all in 6 of 45, so one cannot stand in for the other
 * without a bench run.
 */
const IDENTIFIER = /`[^`\n]+`|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Za-z]+_[A-Za-z0-9_]+\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)/g;

/**
 * The question's kind cues and how many code identifiers it names. Pure.
 *
 * A named identifier makes a question `symbol`, except under a locate cue: a
 * locate question usually names the code it is looking for ("where is the
 * check in `save_page`?"), and every locate question in the study did. That
 * exemption ends where the question also asks what named code does, returns
 * or requires ("where is X, and what does `foo` return?"): that half is a
 * symbol question, and the whole is mixed.
 */
function classifyQuestion(question: string): { kinds: QuestionKind[]; identifiers: number } {
  const identifiers = new Set((question.match(IDENTIFIER) ?? []).map((m) => m.replace(/`/g, "").replace(/\(\)$/, ""))).size;
  const kinds: QuestionKind[] = [];
  if (LOCATE.test(question)) kinds.push("locate");
  if (BEHAVIOR.test(question)) kinds.push("behavior");
  if (identifiers > 0 && (!kinds.includes("locate") || SYMBOL_ASK.test(question))) kinds.push("symbol");
  return { kinds, identifiers };
}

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
  if (!isFrozenAskConfiguration(input.agent)) reasons.push("agent-not-frozen");
  if (input.transcriptTurns > policy.maxTranscriptTurns) reasons.push("follow-up");
  if (input.question.length > policy.maxQuestionChars) reasons.push("long-question");
  if (kinds.length === 0) reasons.push("no-kind");
  else if (kinds.length > 1) reasons.push("mixed-kinds");
  else if (!policy.routedKinds.includes(kinds[0])) reasons.push("kind-not-routed");
  if (topScore === null || margin === null) {
    if (reasons.length === 0) reasons.push("no-retrieval");
  } else if (topScore < policy.minTopScore || margin < policy.minMargin) reasons.push("weak-retrieval");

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
 * True when every retrieval-free rule held and only the missing retrieval
 * kept the question: the one case where building an EvidencePack can still
 * route it (ADR-0069).
 */
export function awaitsRetrieval(decision: AskRouteDecision): boolean {
  return decision.reasons.length === 1 && decision.reasons[0] === "no-retrieval";
}

/**
 * How far retrieval concentration clears its floors, for a single-kind
 * question: a constant 0.5, plus the best Page's score and its lead, each
 * scaled to twice and four times its floor and capped at 1. A question that
 * clears both floors therefore scores at least 0.5 + 0.125 + 0.0625 = 0.6875,
 * under any thresholds, which is why `minConfidence` only binds above that.
 */
function routeConfidence(features: AskRoutingFeatures, policy: AskRoutingPolicy): number {
  if (features.kinds.length !== 1 || features.topScore === null || features.margin === null) return 0;
  const score = Math.min(1, features.topScore / (2 * Math.max(policy.minTopScore, 1e-6)));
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
 * Why an attempt ended without an answer the turn kept: for the routed
 * attempt, why it handed over to the fallback; for the fallback attempt, why
 * it failed. A cancellation is none of these: the person who cancelled wants
 * nothing more run, so it never falls back.
 *
 * - `capacity`: the provider was overloaded or rate-limited past its retries.
 * - `provider-error`: any other failed invocation, a network failure or a
 *   500/503 included (a 503 cannot be told apart from a failing server).
 * - `malformed`: the provider's body or the Agent's output never parsed or
 *   validated.
 * - `timeout`: the routed attempt outlived its own deadline.
 * - `unavailable`: the routed Agent could not be built.
 * - `quality-gate`: the routed answer failed {@link askQualityGate}.
 */
export type AskFallbackCause =
  | "provider-error"
  | "capacity"
  | "malformed"
  | "timeout"
  | "quality-gate"
  | "unavailable";

export type AskAttemptRecord = {
  configuration: AskConfiguration;
  outcome: "answered" | "failed" | "cancelled";
  /**
   * Why this attempt handed over (the routed attempt, a quality-gate miss
   * included) or why it failed outright (the fallback); null on an answer the
   * turn kept, and on a cancellation.
   */
  cause: AskFallbackCause | null;
  durationMs: number;
};

/** What a trace keeps of one routed Ask turn: no question text, no answer. */
export type AskRoutingRecord = {
  decision: AskRouteDecision;
  /**
   * The EvidencePack the decision read its retrieval from, and the routed
   * attempt answered from: its id, never its evidence. Null when none was
   * built, because another rule kept the question or the pack failed.
   */
  packId: string | null;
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
