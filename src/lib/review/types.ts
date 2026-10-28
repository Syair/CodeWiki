/**
 * Review's data contract (ADR-0070): the pinned snapshot, the changed units,
 * and the candidates three deterministic sources list beside a change. A
 * candidate is a place to read, never a finding.
 */

/** Bumped whenever a discovery or ordering rule changes (ADR-0070 "Order"). */
export const REVIEW_POLICY_VERSION = "review-1";

export type ReviewComparison = "branch" | "commits";

export type ReviewRequest =
  /** `before` is the merge-base of `base` and `head`. */
  | { comparison: "branch"; base: string; head: string }
  /** `before` and `head` are the two commits as chosen. */
  | { comparison: "commits"; before: string; head: string };

export type ReviewWiki =
  /** The wiki dir as it stood at `before` (In-repo shape). */
  | { kind: "in-repo"; commit: string; wikiRel: string }
  /** A Wiki repository's HEAD, pinned when the snapshot was made: chosen apart from the code. */
  | { kind: "wiki-repository"; commit: string; wikiRel: string }
  | { kind: "unavailable"; reason: string };

export type ReviewSnapshot = {
  /** Digest of every field below: the same inputs always name the same snapshot. */
  id: string;
  /** The code repository's top level, as git prints it. */
  repository: string;
  /** The source root relative to that top level, posix; "" at the top. */
  sourceRel: string;
  comparison: ReviewComparison;
  requested: { base: string; head: string };
  before: string;
  head: string;
  wiki: ReviewWiki;
  policy: string;
};

export type ChangedFile = {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Declarations the change touched; null when the language has no grammar or the file could not be parsed. */
  symbols: { changed: string[]; added: string[]; removed: string[] } | null;
  /** Analyses this file did not get, said once here rather than left implied. */
  unanalyzed: string[];
};

export type CandidateSource = "shared-page" | "import" | "occurrence";

export type CandidateUnit = {
  path: string;
  symbol: string | null;
  lines: [number, number] | null;
  /** The Citation unit key: `path#symbol`, `path#Lstart-end` or `path`. */
  key: string;
};

type EvidenceBase = {
  /** Changed unit keys (`path#symbol`, or `path` for a whole file) that reached the candidate. */
  triggers: string[];
  /** How many candidates the same piece of evidence listed: lower is more specific. */
  fanOut: number;
};

export type CandidateEvidence =
  | (EvidenceBase & {
      source: "shared-page";
      page: { id: string | null; slug: string; title: string };
      /** Which References the Page was read through. */
      citations: "body" | "frontmatter";
    })
  | (EvidenceBase & { source: "import"; importer: string; changedFile: string; names: string[] })
  | (EvidenceBase & {
      source: "occurrence";
      name: string;
      line: number;
      kind: "use" | "match";
      support: "syntax" | "lexical";
    });

export type ReviewCandidate = {
  /** Stable within one snapshot only. */
  id: string;
  unit: CandidateUnit;
  sources: CandidateSource[];
  triggers: string[];
  evidence: CandidateEvidence[];
  /** What the order read, in precedence order (ADR-0070). */
  order: { sources: number; fanOut: number; granularity: "symbol" | "lines" | "file"; test: boolean };
};

export type SourceReport = {
  source: CandidateSource;
  status: "ran" | "disabled" | "unavailable";
  /** Why it did not run, or what it could not see while running. */
  notes: string[];
};

export type ReviewDiscovery = {
  snapshot: ReviewSnapshot;
  changes: ChangedFile[];
  candidates: ReviewCandidate[];
  sources: SourceReport[];
};
