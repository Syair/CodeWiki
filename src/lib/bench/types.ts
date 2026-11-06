/**
 * The benchmark contract (COD-205).
 *
 * One frozen measurement of a CodeWiki workflow, repeated N times, scored
 * deterministically. Every type here exists to make a later experiment
 * *attributable*: a number that moved must be traceable to the one variable
 * the experiment changed, and to nothing else.
 *
 * Two rules shape the whole file:
 *
 *   - **Absence means unobservable, never zero.** A CLI Agent cannot see its
 *     own internal rounds (`agent.ts:310`), so a metric it cannot report is
 *     {@link Observed} `unavailable`, not `0`. Filling a zero would make a CLI
 *     run look infinitely efficient. This mirrors `PlanningTokenAttribution`.
 *   - **Free text never reaches a persisted record.** Counts, digests, and
 *     bounded categories only; full transcripts are a separate, gitignored
 *     local artifact.
 */

import type { AgentTerminalReason } from "@/lib/agents/agent";
import type { NativeRuntimePolicy } from "@/lib/agents/runtime/policy";
import type { ImpactPolicy } from "@/lib/drift/impact";
import type { EvidenceSelectionConfig } from "@/lib/evidence/pack";
import type { AskConfiguration, AskRoutingPolicy } from "@/lib/wiki/ask-routing";

/** The three complete workflows the benchmark exercises. */
export type BenchWorkflow = "qa" | "flow" | "diff";

/**
 * Which case collection a run covers. `smoke` is the harness-development
 * configuration — one case per workflow, enough to prove the runner works and
 * nowhere near enough to characterize an Agent. Only `blessed` results are a
 * baseline, and only `blessed` results are committed.
 */
export type BenchCaseSet = "smoke" | "blessed";

/* ------------------------------------------------------------------ */
/* Gold evidence                                                       */
/* ------------------------------------------------------------------ */

/** A Page's immutable frontmatter id (ADR-0013) — stable across renames. */
export type GoldPageId = string;

/** One symbol Reference, matched on (path, symbol). */
export type GoldSymbolRef = { path: string; symbol: string };

/**
 * Gold split into two strictness tiers, which is what keeps one debatable
 * annotation from failing every run forever: `required` must all be hit,
 * `acceptable` neither earns credit nor counts against precision.
 */
export type GoldBucket<T> = { required: T[]; acceptable: T[] };

/* ------------------------------------------------------------------ */
/* Cases                                                               */
/* ------------------------------------------------------------------ */

type CaseBase = {
  /** Stable identity. Never renamed — results are compared across months. */
  id: string;
  sets: BenchCaseSet[];
};

/**
 * What a question asks for (COD-208): where something lives, what a named
 * symbol does, or how a behaviour plays out. Routing never reads it; it
 * classifies the question text on its own. Analyses slice by it.
 */
export const QA_KINDS = ["locate", "symbol", "behavior"] as const;
export type QaKind = (typeof QA_KINDS)[number];

export type QaCase = CaseBase & {
  workflow: "qa";
  question: string;
  /**
   * The annotation: the question's kind and difficulty, and the
   * adjudicator's reason for its gold. Not part of the run's identity
   * (`digestManifest` leaves them out); no run or scorer reads them.
   */
  kind?: QaKind;
  difficulty?: string;
  reason?: string;
  gold: {
    /**
     * Ask is wiki-scoped (ADR-0052): its five tools read Pages and nothing
     * else, so a QA run never touches source. Gold is Pages, and there is no
     * source-file retrieval to score here — that signal belongs to `flow` and
     * `diff`, which do use the repository tools.
     */
    pages: GoldBucket<GoldPageId>;
  };
};

export type FlowCase = CaseBase & {
  workflow: "flow";
  topic: string;
  gold: { references: GoldBucket<GoldSymbolRef> };
};

export type DiffCase = CaseBase & {
  workflow: "diff";
  /** This pair is the case's own anchor, overriding the manifest's. */
  shaBefore: string;
  shaAfter: string;
  gold: {
    /** Pages that must be flagged. Missing one is a hard failure. */
    affectedPages: GoldPageId[];
    /** The bidirectional judgement: new References land, deleted ones go. */
    referencesAfter: {
      mustContain: GoldSymbolRef[];
      mustNotContain: GoldSymbolRef[];
    };
  };
};

export type BenchCase = QaCase | FlowCase | DiffCase;

export type BenchManifest = {
  version: 1;
  /** Worktree checkout base for `qa`/`flow`; pins `src/` and `.codewiki/` together. */
  anchor: string;
  scorerVersion: number;
  cases: BenchCase[];
};

/* ------------------------------------------------------------------ */
/* Fingerprint — two halves, deliberately                              */
/* ------------------------------------------------------------------ */

/**
 * What must match *exactly* for two runs to be comparable at all. A mismatch
 * here means the question changed, so the answers cannot be lined up.
 *
 * `manifestDigest` covers the anchor sha, every case's gold, and each diff
 * case's sha pair in one field — the manifest already holds all of it.
 */
export type BenchEnvironment = {
  manifestDigest: string;
  caseSet: BenchCaseSet;
  scorerVersion: number;
  trials: number;
  /** The case ids a `--case` run was limited to; absent for a whole set. */
  caseIds?: string[];
};

/**
 * What the experiment is *changing*. Differences here are the point, not a
 * problem — this is what a baseline and a candidate disagree about.
 *
 * Note `codewikiSha` is the CodeWiki doing the documenting, distinct from the
 * manifest's `anchor`, which pins what is being documented. COD-211 moves the
 * former and leaves the latter alone; that is what makes it controlled.
 */
export type BenchTreatment = {
  agent: {
    id: string;
    model: string | null;
    effort: string | null;
    transport: "api" | "cli";
    /** CLI version string; null for API transports, which have no binary. */
    version: string | null;
  };
  repositoryAccess: Record<BenchWorkflow, "none" | "scoped" | "full">;
  budgets: {
    maxToolRounds: number;
    maxToolResultChars: number;
    maxInvocationToolChars: number;
    maxOutputTokens: number;
  };
  /** Digest of the prompt *templates* — catches a reworded authoring guide. */
  promptTemplateDigest: string;
  codewikiSha: string | null;
  /**
   * The repository tools a native Agent declared (COD-211). Absent means the
   * frozen baseline set, so a baseline treatment's fingerprint is unchanged.
   */
  repositoryTools?: "symbols";
  /**
   * The EvidencePack selection pre-loaded into the qa prompt (COD-204). Absent
   * means none, so a baseline treatment's fingerprint is unchanged.
   */
  evidence?: BenchEvidenceTreatment;
  /**
   * The impact policy a diff case plans its refresh under (COD-210). Absent
   * means the drift check alone picks the Pages, so a baseline treatment's
   * fingerprint is unchanged.
   */
  impact?: BenchImpactTreatment;
  /**
   * The Ask routing policy qa cases run under (COD-208). Absent means every
   * turn runs on the treatment's Agent, as before routing, so a baseline
   * treatment's fingerprint is unchanged.
   */
  routing?: BenchRoutingTreatment;
};

/** Ask routing, as a treatment records it (COD-208). */
export type BenchRoutingTreatment = {
  version: number;
  policy: AskRoutingPolicy;
  routed: AskConfiguration;
  fallback: AskConfiguration;
  /**
   * The native-runtime overrides the routed Agent runs under (one request
   * per provider round). Absent from runs that predate it, whose routed
   * Agent retried each round in place under the frozen defaults.
   */
  routedRuntimePolicy?: Partial<NativeRuntimePolicy>;
  /**
   * The EvidencePack configuration the routed prompt is built under: the
   * `--evidence` treatment when the run names one, else routing's own
   * default. Absent from runs that predate it.
   */
  evidence?: BenchEvidenceTreatment;
};

/** An impact policy, as a treatment records it (COD-210). */
export type BenchImpactTreatment = {
  version: number;
  /** The preset the run named, such as `default` or `symbol`. */
  preset: string;
  policy: ImpactPolicy;
};

/**
 * An EvidencePack configuration, as a treatment records it (COD-204): the
 * whole selection config, so a field added to it is part of the treatment
 * without a second edit here.
 */
export type BenchEvidenceTreatment = EvidenceSelectionConfig & {
  version: number;
  /** The workflows the pack is built for; the others run as the baseline. */
  workflows: BenchWorkflow[];
  retrieval: string;
  /** The retrieval strategy's own version (COD-207). */
  retrievalVersion?: number;
  candidateCap: number;
};

export type BenchFingerprint = {
  environment: BenchEnvironment;
  treatment: BenchTreatment;
};

/** Why two runs may or may not be lined up against each other. */
export type ComparabilityVerdict =
  | { comparable: true; differingTreatment: string[] }
  | { comparable: false; differingEnvironment: string[] };

/* ------------------------------------------------------------------ */
/* Observation provenance                                              */
/* ------------------------------------------------------------------ */

/**
 * A metric the running transport may or may not be able to observe.
 *
 * `unavailable` is a value, not an absence of one: it must survive
 * serialization, aggregation, and rendering as a distinct thing from a real
 * measurement of zero.
 */
export type Observed<T> =
  | { source: "provider" | "estimated"; value: T }
  | { source: "unavailable" };

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

export type BenchScores = {
  recall: number;
  precision: number;
  f1: number;
};

/** How early the Agent's read path reached gold evidence. Ordered, so @K applies. */
export type ToolRetrieval = {
  recallAt3: number;
  recallAt5: number;
  /** 1/rank of the first gold file touched; 0 when none was. */
  reciprocalRank: number;
};

/**
 * Observations recorded alongside a verdict but never folded into `success`.
 * Each answers a question the aggregate scores cannot.
 */
export type BenchTrialNotes = {
  /** qa: no tool channel, so the Agent answered over pre-retrieved passages. */
  degraded?: boolean;
  /** qa: cited quotes the verifier could not find verbatim in the Page. */
  unverifiedQuotes?: number;
  /** flow: 1 = first try, 2 = passed the single ADR-0007 validation retry. */
  validationAttempt?: 1 | 2;
  /** diff: Pages flagged beyond gold. Soft — over-refreshing beats staleness. */
  falsePositivePages?: number;
};

export type ScorerVerdict = {
  success: boolean;
  scores: BenchScores;
  notes: BenchTrialNotes;
};

/* ------------------------------------------------------------------ */
/* Workflow outputs — what the runner reduces a real run down to       */
/* ------------------------------------------------------------------ */

export type QaOutput = {
  /** Page ids the answer cited. */
  pages: GoldPageId[];
  quotesVerified: number;
  quotesTotal: number;
  degraded: boolean;
};

export type FlowOutput = {
  references: GoldSymbolRef[];
  validationPassed: boolean;
  validationAttempt: 1 | 2;
  allReferencesResolvable: boolean;
};

export type DiffOutput = {
  flaggedPages: GoldPageId[];
  referencesAfter: GoldSymbolRef[];
};

/* ------------------------------------------------------------------ */
/* Trial records                                                       */
/* ------------------------------------------------------------------ */

/**
 * A bounded failure vocabulary. The Agent-side values come from
 * `AgentTerminalReason`; the rest are scorer- and harness-side outcomes.
 * Bounded because these are persisted and grouped — an open string would let
 * provider prose into committed results.
 */
export type BenchFailureCategory =
  | AgentTerminalReason
  | "gold-missing"
  | "output-unparseable"
  | "validation-failed"
  | "scorer-error";

export type BenchTrial = {
  runId: string;
  caseId: string;
  workflow: BenchWorkflow;
  trialIndex: number;
  durationMs: number;
  success: boolean;
  /** Null when the run failed before anything could be scored. */
  scores: BenchScores | null;
  toolRetrieval: Observed<ToolRetrieval>;
  usage: Observed<{
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    reasoningTokens?: number;
  }>;
  telemetry: {
    terminalReason: AgentTerminalReason;
    apiRounds: Observed<number>;
    toolCalls: Observed<Record<string, number>>;
    retries: Observed<number>;
  };
  failure: BenchFailureCategory | null;
  notes: BenchTrialNotes;
};

/* ------------------------------------------------------------------ */
/* Aggregates                                                          */
/* ------------------------------------------------------------------ */

export type Distribution = { p50: number; p95: number; mean: number };

export type CaseAggregate = {
  caseId: string;
  workflow: BenchWorkflow;
  n: number;
  successRate: number;
  /** Null when no trial of this case produced scores. */
  scores: {
    recall: Distribution;
    precision: Distribution;
    f1: Distribution;
  } | null;
  efficiency: {
    durationMs: Distribution;
    apiRounds: Observed<Distribution>;
    inputTokens: Observed<Distribution>;
    outputTokens: Observed<Distribution>;
  };
  /** How early the read path reached gold (COD-209); unavailable unless every
   * trial's trace observed it. */
  retrieval: {
    recallAt5: Observed<Distribution>;
    reciprocalRank: Observed<Distribution>;
  };
  /** Category → count. Absent categories did not occur. */
  failures: Partial<Record<BenchFailureCategory, number>>;
};

export type RunAggregate = {
  runId: string;
  fingerprint: BenchFingerprint;
  cases: CaseAggregate[];
};
