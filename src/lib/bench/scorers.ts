/**
 * Deterministic scoring for the three benchmark workflows (COD-205).
 *
 * Pure functions only: no IO, no git, no network, no clock. That is what makes
 * them cheap to test exhaustively, and it is why the acceptance criteria name
 * scoring as something tests must cover.
 *
 * All three workflows share one judgement, `compareSets`:
 *
 *   hits   = produced ∩ required
 *   extras = produced − required − acceptable      // `acceptable` is free
 *   strict = hits covers required, and extras is empty
 *
 * `strict` is bidirectional on purpose. A recall-only bar would be maximized
 * by citing the entire repository, so the metric would reward the one
 * behaviour it most needs to discourage.
 */

import type {
  BenchScores,
  DiffCase,
  DiffOutput,
  FlowCase,
  FlowOutput,
  GoldBucket,
  GoldPageId,
  GoldSymbolRef,
  QaCase,
  QaOutput,
  ScorerVerdict,
  ToolRetrieval,
} from "./types";

/** The shared set judgement, with the strict verdict and its component scores. */
export type SetComparison = BenchScores & {
  hits: number;
  extras: number;
  /** Every `required` hit and nothing outside `required ∪ acceptable`. */
  strict: boolean;
};

/** A Page is identified by its own id; a Reference by `(path, symbol)`. */
const pageKey = (id: GoldPageId): string => id;
const referenceKey = (ref: GoldSymbolRef): string => `${ref.path}::${ref.symbol}`;

/** Narrow a comparison to the three numbers a verdict carries. */
function scoresOf({ recall, precision, f1 }: SetComparison): BenchScores {
  return { recall, precision, f1 };
}

/**
 * Compare a produced set against two-tier gold.
 *
 * `key` projects an item to its identity string, so a symbol Reference can be
 * matched on `(path, symbol)` while a Page is matched on its id. Everything
 * below operates on those keys rather than the items: two distinct objects
 * naming the same symbol are the same citation, and a `Set` of the items
 * themselves would compare by reference and never collapse them.
 *
 * An empty `required` set makes recall vacuously 1; precision still bites, so
 * a case with only `acceptable` gold still penalizes invention.
 */
export function compareSets<T>(
  produced: readonly T[],
  gold: GoldBucket<T>,
  key: (item: T) => string,
): SetComparison {
  const producedKeys = new Set(produced.map(key));
  const required = new Set(gold.required.map(key));
  const acceptable = new Set(gold.acceptable.map(key));

  let hits = 0;
  let extras = 0;
  for (const k of producedKeys) {
    if (required.has(k)) hits += 1;
    else if (!acceptable.has(k)) extras += 1;
  }

  // Each guard is a real case, not defensive padding: no gold to miss, and
  // nothing produced that precision could judge.
  const recall = required.size === 0 ? 1 : hits / required.size;
  const precision = hits + extras === 0 ? 0 : hits / (hits + extras);
  const f1 =
    recall + precision === 0 ? 0 : (2 * recall * precision) / (recall + precision);

  return { hits, extras, recall, precision, f1, strict: hits === required.size && extras === 0 };
}

/**
 * How early the Agent's read path reached gold source files.
 *
 * `readSequence` is first-touch-ordered: a file re-read later keeps its first
 * position. Recorded, never scored — see {@link QaCase}.
 *
 * The two metrics want opposite traversals, so they get separate ones. Recall@K
 * is a *fraction* — how much of gold the first K reads covered — and must walk
 * all K. The reciprocal rank only asks where the first hit landed, and stops
 * there.
 *
 * With an empty `goldFiles` the metrics are vacuous (recall 1, rr 0); with an
 * empty `readSequence` (an unobservable transport) the caller should report
 * `unavailable` rather than calling this at all.
 *
 * Nothing produces a `readSequence` today: repository-tool telemetry buckets
 * calls by tool *name* (`deepseek.ts:371`) and records no paths, and Ask never
 * reads source at all. Tool-event capture belongs to COD-209, so every trial
 * currently reports `toolRetrieval: unavailable` — honestly, rather than
 * fabricating a read path. This is kept and tested so that ticket has a scorer
 * waiting rather than a metric to design under time pressure.
 */
export function scoreToolRetrieval(
  readSequence: readonly string[],
  goldFiles: readonly string[],
): ToolRetrieval {
  const gold = new Set(goldFiles);

  const recallAt = (k: number): number => {
    if (gold.size === 0) return 1;
    const found = new Set(readSequence.slice(0, k).filter((file) => gold.has(file)));
    return found.size / gold.size;
  };

  const firstHit = readSequence.findIndex((file) => gold.has(file));

  return {
    recallAt3: recallAt(3),
    recallAt5: recallAt(5),
    reciprocalRank: firstHit === -1 ? 0 : 1 / (firstHit + 1),
  };
}

/**
 * Code question answering.
 *
 * success = strict Page-set match **and** every cited quote verified verbatim.
 * An unverified quote is an unsupported claim, which is a grounding failure
 * however well the Page set scored.
 */
export function scoreQa(benchCase: QaCase, output: QaOutput): ScorerVerdict {
  const pages = compareSets(output.pages, benchCase.gold.pages, pageKey);
  const unverifiedQuotes = output.quotesTotal - output.quotesVerified;

  return {
    success: pages.strict && unverifiedQuotes === 0,
    scores: scoresOf(pages),
    notes: { degraded: output.degraded, unverifiedQuotes },
  };
}

/**
 * Flow Page generation.
 *
 * success = validation passed **and** strict Reference-set match **and** every
 * Reference resolvable. `validationAttempt` is recorded, not penalized: a Page
 * that passed on the single ADR-0007 retry is still a usable Page, but the
 * retry rate is exactly the kind of thing a later experiment should move.
 */
export function scoreFlow(benchCase: FlowCase, output: FlowOutput): ScorerVerdict {
  const references = compareSets(
    output.references,
    benchCase.gold.references,
    referenceKey,
  );

  return {
    success:
      output.validationPassed && references.strict && output.allReferencesResolvable,
    scores: scoresOf(references),
    notes: { validationAttempt: output.validationAttempt },
  };
}

/**
 * Diff refresh — the one asymmetric verdict.
 *
 * success = every gold-affected Page flagged (superset, not equality)
 *           **and** `mustContain` all present **and** `mustNotContain` all absent.
 *
 * Flagging a Page gold did not require is recorded as `falsePositivePages` and
 * never fails the case: a stale Page misleads a reader, while an extra refresh
 * only costs tokens. `scores` still reports precision so the cost stays visible.
 *
 * Note the two Reference conditions iterate *gold*, not the output. Iterating
 * the output inverts them into "everything produced was expected", which an
 * empty result satisfies vacuously — a Page that dropped every Reference would
 * pass.
 */
export function scoreDiff(benchCase: DiffCase, output: DiffOutput): ScorerVerdict {
  const pages = compareSets(
    output.flaggedPages,
    { required: benchCase.gold.affectedPages, acceptable: [] },
    pageKey,
  );

  const after = new Set(output.referencesAfter.map(referenceKey));
  const { mustContain, mustNotContain } = benchCase.gold.referencesAfter;

  // Superset, not `strict`: extras are the cost of caution, and cost is not failure.
  const everyAffectedPageFlagged = pages.recall === 1;
  const newReferencesLanded = mustContain.every((ref) => after.has(referenceKey(ref)));
  const deletedReferencesGone = mustNotContain.every(
    (ref) => !after.has(referenceKey(ref)),
  );

  return {
    success: everyAffectedPageFlagged && newReferencesLanded && deletedReferencesGone,
    scores: scoresOf(pages),
    notes: { falsePositivePages: pages.extras },
  };
}
