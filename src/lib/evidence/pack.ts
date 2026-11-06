/**
 * **EvidencePack** (COD-204): the deterministic, explainable, token-budgeted
 * selection of repository evidence a workflow puts in front of the model.
 *
 * It is a contract, not a pipeline. A retriever proposes candidates, each
 * carrying named signals in [0, 1]. This module scores them with weights it
 * records, orders them by a total order it documents, and fills a declared
 * token budget. It writes down why each item made it in and why each
 * candidate stayed out. Nothing here calls a model or reads the disk, so the
 * same task, revision, candidates and configuration always produce the same
 * bytes. A benchmark can then attribute a change in quality to a change in
 * the pack, and COD-207's retrieval strategies plug in at the candidate seam
 * without touching selection.
 *
 * Tokens are estimated at a fixed characters-per-token rate, the same
 * conservative one Planning uses (`CHARS_PER_TOKEN`). A provider tokenizer
 * differs between Agents, and the pack must not.
 */

import { createHash } from "node:crypto";
import { CHARS_PER_TOKEN } from "@/lib/agents/token-usage";

/**
 * Bump when the pack's shape or selection semantics change.
 *
 * 2: COD-204 (`minPartialTokens` bounds the partial item as included, not the
 * budget left; Ask's revision is the full commit sha) and, separately, COD-207
 * (the `semantic` and `rerank` signals, and the retriever's version, index and
 * fallback metadata) each called their change v2.
 * 3: both v2 lines together, so a pack names which one it is.
 */
export const EVIDENCE_PACK_VERSION = 3;

/** The signals a candidate may carry. Absent means 0. */
export const EVIDENCE_SIGNALS = [
  "query",
  "page",
  "title",
  "symbol",
  "proximity",
  "semantic",
  "rerank",
  "test",
  "change",
] as const;
export type EvidenceSignal = (typeof EVIDENCE_SIGNALS)[number];
export type EvidenceSignals = Partial<Record<EvidenceSignal, number>>;
export type EvidenceWeights = Record<EvidenceSignal, number>;

/**
 * Kinds in tie-break order: when two candidates score the same, the more
 * specific evidence wins, then the id decides.
 */
export const EVIDENCE_KINDS = ["symbol-window", "file-window", "page-section", "page"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Where a candidate's text lives. Identifiers only, never content. */
export type EvidenceLocation = {
  slug?: string;
  /** Display only: a Page title or heading is prose, so a trace leaves it out. */
  title?: string;
  pageId?: string;
  heading?: string;
  path?: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
};

export type EvidenceCandidate = {
  /** Stable, unique within a candidate set: the dedupe and tie-break key. */
  id: string;
  kind: EvidenceKind;
  location: EvidenceLocation;
  /** The retriever that proposed it, such as "wiki-lexical". */
  provenance: string;
  signals: EvidenceSignals;
  /** The evidence itself, verbatim. */
  text: string;
  /** A shorter stand-in, used only under the "summary" overflow policy. */
  summary?: string;
};

/**
 * What to do with a candidate that does not fit the remaining budget whole:
 * keep a verbatim prefix, swap in its summary, or drop it.
 */
export type EvidenceOverflow = "truncate" | "summary" | "drop";

export type EvidenceSelectionConfig = {
  /** The evidence budget. Selected text never estimates above it. */
  budgetTokens: number;
  weights: EvidenceWeights;
  /** Candidates scoring below this are dropped before the budget is filled. */
  minScore: number;
  /** Items in one pack, whatever the budget. */
  maxItems: number;
  overflow: EvidenceOverflow;
  /** A truncated or summarized item smaller than this is not worth including. */
  minPartialTokens: number;
  charsPerToken: number;
};

export type EvidenceTask = {
  workflow: string;
  /** The question, topic or change the evidence serves. */
  query: string;
};

export type EvidenceRevision = {
  /** The source commit, or null outside a repository. */
  sha: string | null;
  /** A digest of the wiki content the candidates came from, when they did. */
  wiki?: string;
};

/** A derived index a retriever used, and the model or algorithm that built it. */
export type EvidenceIndex = {
  /** Such as `hashed-subword`. */
  model: string;
  modelVersion: number;
  /** The content the index was built from; a different digest is a stale index. */
  digest: string;
};

/** How the candidates were produced: the seam COD-207's strategies vary. */
export type EvidenceRetrieval = {
  strategy: string;
  /** The strategy's own version, bumped when its scoring changes. */
  version?: number;
  /** Units the retriever examined, such as Page sections. */
  scanned: number;
  /** The most candidates it may return. */
  cap: number;
  index?: EvidenceIndex;
  /** Why the strategy fell back to a simpler one, when it did. */
  fallback?: string;
};

export type EvidenceForm = "full" | "truncated" | "summary";

export type EvidenceItem = {
  /** 1-based position in the pack. */
  rank: number;
  id: string;
  kind: EvidenceKind;
  location: EvidenceLocation;
  provenance: string;
  score: number;
  signals: EvidenceSignals;
  form: EvidenceForm;
  /** Estimated tokens of `text` as included. */
  tokens: number;
  /** Estimated tokens of the candidate's full text. */
  fullTokens: number;
  /** sha256 of the included text, so a trace can name it without holding it. */
  digest: string;
  reason: string;
  text: string;
};

export type EvidenceDropReason =
  | "duplicate"
  | "empty"
  | "below-min-score"
  | "max-items"
  | "over-budget";

export type DroppedEvidence = {
  id: string;
  kind: EvidenceKind;
  provenance: string;
  score: number;
  fullTokens: number;
  reason: EvidenceDropReason;
};

export type EvidencePack = {
  version: typeof EVIDENCE_PACK_VERSION;
  /** sha256 over everything below, so equal ids mean equal packs. */
  packId: string;
  task: EvidenceTask;
  revision: EvidenceRevision;
  retrieval: EvidenceRetrieval | null;
  config: EvidenceSelectionConfig;
  budgetTokens: number;
  usedTokens: number;
  candidateCount: number;
  items: EvidenceItem[];
  dropped: DroppedEvidence[];
};

/** Query relevance first; the rest refine. The weights are part of the pack. */
export const DEFAULT_EVIDENCE_WEIGHTS: Readonly<EvidenceWeights> = Object.freeze({
  query: 0.35,
  page: 0.2,
  title: 0.2,
  symbol: 0.15,
  proximity: 0.1,
  semantic: 0.25,
  rerank: 0.35,
  test: 0,
  change: 0,
});

/** The ~8k-token planning scale (`MAX_SCOUT_PROMPT_TOKENS`) as the default. */
export const DEFAULT_EVIDENCE_CONFIG: Readonly<EvidenceSelectionConfig> = Object.freeze({
  budgetTokens: 8_000,
  weights: DEFAULT_EVIDENCE_WEIGHTS,
  minScore: 0.05,
  maxItems: 24,
  overflow: "truncate",
  minPartialTokens: 64,
  charsPerToken: CHARS_PER_TOKEN,
});

export function resolveEvidenceConfig(
  overrides: Partial<EvidenceSelectionConfig> = {},
): EvidenceSelectionConfig {
  const base = DEFAULT_EVIDENCE_CONFIG;
  const whole = (value: number | undefined, fallback: number, min: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
  const weights = { ...base.weights } as EvidenceWeights;
  for (const signal of EVIDENCE_SIGNALS) {
    const value = overrides.weights?.[signal];
    if (value !== undefined && Number.isFinite(value)) weights[signal] = value;
  }
  return {
    budgetTokens: whole(overrides.budgetTokens, base.budgetTokens, 0),
    weights,
    minScore:
      overrides.minScore !== undefined && Number.isFinite(overrides.minScore)
        ? overrides.minScore
        : base.minScore,
    maxItems: whole(overrides.maxItems, base.maxItems, 0),
    overflow: overrides.overflow ?? base.overflow,
    minPartialTokens: whole(overrides.minPartialTokens, base.minPartialTokens, 1),
    charsPerToken: whole(overrides.charsPerToken, base.charsPerToken, 1),
  };
}

export function estimateTokens(text: string, charsPerToken: number): number {
  return Math.ceil(text.length / charsPerToken);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Six decimals, so float noise from summation order cannot reorder a pack. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function clamp01(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** The weighted sum of a candidate's clamped signals. */
export function scoreCandidate(signals: EvidenceSignals, weights: EvidenceWeights): number {
  let total = 0;
  for (const signal of EVIDENCE_SIGNALS) total += weights[signal] * clamp01(signals[signal]);
  return round(total);
}

/** Only the signals that are present and non-zero, in canonical order. */
function canonicalSignals(signals: EvidenceSignals): EvidenceSignals {
  const out: EvidenceSignals = {};
  for (const signal of EVIDENCE_SIGNALS) {
    const value = clamp01(signals[signal]);
    if (value > 0) out[signal] = round(value);
  }
  return out;
}

function canonicalLocation(location: EvidenceLocation): EvidenceLocation {
  const out: EvidenceLocation = {};
  if (location.slug !== undefined) out.slug = location.slug;
  if (location.title !== undefined) out.title = location.title;
  if (location.pageId !== undefined) out.pageId = location.pageId;
  if (location.heading !== undefined) out.heading = location.heading;
  if (location.path !== undefined) out.path = location.path;
  if (location.symbol !== undefined) out.symbol = location.symbol;
  if (location.startLine !== undefined) out.startLine = location.startLine;
  if (location.endLine !== undefined) out.endLine = location.endLine;
  return out;
}

function canonicalRetrieval(retrieval: EvidenceRetrieval): EvidenceRetrieval {
  return {
    strategy: retrieval.strategy,
    ...(retrieval.version !== undefined ? { version: retrieval.version } : {}),
    scanned: retrieval.scanned,
    cap: retrieval.cap,
    ...(retrieval.index
      ? {
          index: {
            model: retrieval.index.model,
            modelVersion: retrieval.index.modelVersion,
            digest: retrieval.index.digest,
          },
        }
      : {}),
    ...(retrieval.fallback !== undefined ? { fallback: retrieval.fallback } : {}),
  };
}

/** Code-unit order, never the locale's: the pack must sort the same everywhere. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Score descending, then kind specificity, then id. A total order. */
export function compareCandidates(
  a: { score: number; kind: EvidenceKind; id: string },
  b: { score: number; kind: EvidenceKind; id: string },
): number {
  if (a.score !== b.score) return b.score - a.score;
  const kind = EVIDENCE_KINDS.indexOf(a.kind) - EVIDENCE_KINDS.indexOf(b.kind);
  if (kind !== 0) return kind;
  return compareIds(a.id, b.id);
}

/**
 * The longest prefix of `text` within `tokens`, cut at the last line break, or
 * else the last space, in its second half. A cut never lands inside a word
 * when it can avoid it, and never leaves more than the budget.
 */
export function truncateToTokens(text: string, tokens: number, charsPerToken: number): string {
  const limit = Math.max(0, tokens * charsPerToken);
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const floor = Math.floor(limit / 2);
  const line = head.lastIndexOf("\n");
  if (line >= floor) return head.slice(0, line).trimEnd();
  const space = head.lastIndexOf(" ");
  if (space >= floor) return head.slice(0, space).trimEnd();
  return head;
}

function strongestSignals(signals: EvidenceSignals, weights: EvidenceWeights): string {
  const parts = EVIDENCE_SIGNALS.filter((signal) => clamp01(signals[signal]) > 0 && weights[signal] > 0)
    .map((signal) => ({ signal, value: weights[signal] * clamp01(signals[signal]) }))
    .sort((a, b) => b.value - a.value || compareIds(a.signal, b.signal))
    .map(({ signal }) => `${signal} ${round(clamp01(signals[signal]))}`);
  return parts.length ? parts.join(", ") : "no signal";
}

type Scored = EvidenceCandidate & { score: number; fullTokens: number };

/**
 * Select an EvidencePack. Pure: equal inputs give equal packs, byte for byte.
 *
 * 1. Duplicate ids keep their first occurrence; empty text is dropped.
 * 2. Every candidate is scored; those under `minScore` are dropped.
 * 3. The rest are visited in {@link compareCandidates} order. Each is included
 *    whole when it fits, partially under the overflow policy when the partial
 *    item fits and estimates at least `minPartialTokens`, and dropped as over
 *    budget otherwise. A smaller candidate further down may still fill the
 *    space a large one could not.
 */
export function selectEvidencePack(input: {
  task: EvidenceTask;
  revision: EvidenceRevision;
  retrieval?: EvidenceRetrieval;
  candidates: readonly EvidenceCandidate[];
  config?: Partial<EvidenceSelectionConfig>;
}): EvidencePack {
  const config = resolveEvidenceConfig(input.config);
  const dropped: DroppedEvidence[] = [];
  const drop = (candidate: EvidenceCandidate, score: number, fullTokens: number, reason: EvidenceDropReason) =>
    dropped.push({
      id: candidate.id,
      kind: candidate.kind,
      provenance: candidate.provenance,
      score,
      fullTokens,
      reason,
    });

  const seen = new Set<string>();
  const scored: Scored[] = [];
  for (const candidate of input.candidates) {
    const score = scoreCandidate(candidate.signals, config.weights);
    const fullTokens = estimateTokens(candidate.text, config.charsPerToken);
    if (seen.has(candidate.id)) {
      drop(candidate, score, fullTokens, "duplicate");
      continue;
    }
    seen.add(candidate.id);
    if (!candidate.text.trim()) drop(candidate, score, fullTokens, "empty");
    else if (score < config.minScore) drop(candidate, score, fullTokens, "below-min-score");
    else scored.push({ ...candidate, score, fullTokens });
  }
  scored.sort(compareCandidates);

  const items: EvidenceItem[] = [];
  let used = 0;
  for (const candidate of scored) {
    if (items.length >= config.maxItems) {
      drop(candidate, candidate.score, candidate.fullTokens, "max-items");
      continue;
    }
    const remaining = config.budgetTokens - used;
    let form: EvidenceForm | null = null;
    let text = candidate.text;
    if (candidate.fullTokens <= remaining) {
      form = "full";
    } else if (remaining >= config.minPartialTokens) {
      // The floor bounds the partial item as included, not the room left: a
      // cut at a paragraph break can land at half the remaining budget, and a
      // summary is usually far shorter than the room it was offered.
      const worthIncluding = (partial: string) =>
        partial.trim() !== "" &&
        estimateTokens(partial, config.charsPerToken) >= config.minPartialTokens;
      if (config.overflow === "truncate") {
        const truncated = truncateToTokens(candidate.text, remaining, config.charsPerToken);
        if (worthIncluding(truncated)) {
          text = truncated;
          form = "truncated";
        }
      } else if (config.overflow === "summary" && candidate.summary) {
        const summary = candidate.summary;
        if (estimateTokens(summary, config.charsPerToken) <= remaining && worthIncluding(summary)) {
          text = summary;
          form = "summary";
        }
      }
    }
    if (!form) {
      drop(candidate, candidate.score, candidate.fullTokens, "over-budget");
      continue;
    }
    const tokens = estimateTokens(text, config.charsPerToken);
    used += tokens;
    const why = strongestSignals(candidate.signals, config.weights);
    items.push({
      rank: items.length + 1,
      id: candidate.id,
      kind: candidate.kind,
      location: canonicalLocation(candidate.location),
      provenance: candidate.provenance,
      score: candidate.score,
      signals: canonicalSignals(candidate.signals),
      form,
      tokens,
      fullTokens: candidate.fullTokens,
      digest: sha256(text),
      reason:
        form === "full"
          ? `score ${candidate.score} (${why}); fits whole`
          : form === "truncated"
            ? `score ${candidate.score} (${why}); truncated ${candidate.fullTokens}→${tokens} tokens to the remaining budget`
            : `score ${candidate.score} (${why}); summarized ${candidate.fullTokens}→${tokens} tokens to the remaining budget`,
      text,
    });
  }

  dropped.sort((a, b) => compareCandidates(a, b) || compareIds(a.reason, b.reason));

  const body = {
    version: EVIDENCE_PACK_VERSION as typeof EVIDENCE_PACK_VERSION,
    task: { workflow: input.task.workflow, query: input.task.query },
    revision: {
      sha: input.revision.sha,
      ...(input.revision.wiki !== undefined ? { wiki: input.revision.wiki } : {}),
    },
    retrieval: input.retrieval ? canonicalRetrieval(input.retrieval) : null,
    config,
    budgetTokens: config.budgetTokens,
    usedTokens: used,
    candidateCount: input.candidates.length,
    items,
    dropped,
  };
  const { version, ...rest } = body;
  return { version, packId: sha256(JSON.stringify(body)), ...rest };
}

/** A location's identifiers: everything but the prose labels. */
function identifiersOf(location: EvidenceLocation): EvidenceLocation {
  const out = canonicalLocation(location);
  delete out.title;
  delete out.heading;
  return out;
}

/**
 * The pack without any evidence text, for a trace (COD-209): identifiers,
 * scores, forms, digests and reasons. Titles and headings are Page prose, so
 * they go too, and the task's query becomes a digest, since a question can
 * quote code.
 */
export function evidencePackSummary(pack: EvidencePack) {
  return {
    version: pack.version,
    packId: pack.packId,
    workflow: pack.task.workflow,
    queryDigest: sha256(pack.task.query),
    revision: pack.revision,
    retrieval: pack.retrieval,
    budgetTokens: pack.budgetTokens,
    usedTokens: pack.usedTokens,
    candidateCount: pack.candidateCount,
    config: {
      weights: pack.config.weights,
      minScore: pack.config.minScore,
      maxItems: pack.config.maxItems,
      overflow: pack.config.overflow,
      minPartialTokens: pack.config.minPartialTokens,
      charsPerToken: pack.config.charsPerToken,
    },
    items: pack.items.map((item) => ({
      rank: item.rank,
      id: item.id,
      kind: item.kind,
      location: identifiersOf(item.location),
      provenance: item.provenance,
      score: item.score,
      signals: item.signals,
      form: item.form,
      tokens: item.tokens,
      fullTokens: item.fullTokens,
      digest: item.digest,
      reason: item.reason,
    })),
    dropped: pack.dropped,
  };
}
export type EvidencePackSummary = ReturnType<typeof evidencePackSummary>;

/**
 * A pack's Pages, best first, each at its best item's score: the retrieval
 * features Ask routing decides on (ADR-0069). Takes a pack or its trace
 * summary, which keep the same items.
 */
export function rankedPages(pack: {
  items: readonly { id: string; score: number; location: { slug?: string } }[];
}): { page: string; score: number }[] {
  const best = new Map<string, number>();
  for (const item of pack.items) {
    const page = item.location.slug ?? item.id;
    if (!best.has(page)) best.set(page, item.score);
  }
  return [...best].map(([page, score]) => ({ page, score })).sort((a, b) => b.score - a.score);
}
