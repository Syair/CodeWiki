/**
 * Scoring for the external-dependency detection study
 * (bench/experiments/dependency-detector.md).
 *
 * A case is one repository at a pinned commit with a person's list of the
 * external dependencies it really has. Detection is scored on identity ids
 * only: evidence positions are not part of gold.
 */

import { z } from "zod";
import {
  DEPENDENCY_KINDS,
  type DependencyKind,
} from "@/lib/code/dependencies/known-dependencies";
import { FULL_SHA_PATTERN } from "@/lib/git";

const goldEntrySchema = z.object({
  /** A table id where the table lists the dependency; any stable id where it does not. */
  id: z.string().min(1),
  kind: z.enum(DEPENDENCY_KINDS),
  /**
   * The generic vendor of a product the table does not list. The table knows
   * the vendor of its own products; for any other, only gold can say that a
   * detected `azure` is the vendor of this entry and not a wrong answer.
   */
  vendor: z.string().min(1).optional(),
  /**
   * Other ids this entry accepts. An Agent that names a dependency picks its
   * own spelling, so gold lists the spellings it takes, before any run: an id
   * that matches none of them is wrong, whatever a reader would say it means.
   */
  aliases: z.array(z.string().min(1)).optional(),
  note: z.string().optional(),
});

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** Clone URL of a public repository. A private checkout cannot be a committed case. */
  repository: z.string().url(),
  sha: z.string().regex(FULL_SHA_PATTERN),
  languages: z.array(z.string().min(1)).min(1),
  annotator: z.string().min(1),
  gold: z.array(goldEntrySchema),
});

export const dependencyCasesSchema = z.object({
  version: z.literal(1),
  /**
   * The pass criteria, written down before the first scored run. Null means
   * not registered yet, and a scored run refuses to start: a threshold chosen
   * after seeing the numbers is not a threshold.
   */
  criteria: z
    .object({
      precision: z.number().min(0).max(1),
      recall: z.number().min(0).max(1),
      registered: z.string().min(1),
    })
    .nullable(),
  cases: z.array(caseSchema),
});

export type DependencyCase = z.infer<typeof caseSchema>;
export type DependencyCriteria = NonNullable<z.infer<typeof dependencyCasesSchema>["criteria"]>;

type Labeled = { id: string; kind: DependencyKind };

export type DependencyScore = {
  truePositives: Labeled[];
  falsePositives: Labeled[];
  falseNegatives: Labeled[];
  /**
   * Detected generic vendors that gold names only by product. Counted as
   * neither right nor wrong: `boto3` proves AWS and cannot prove S3, so the
   * vendor is true, and the missing product is already a false negative.
   */
  vendorOnly: string[];
};

export function scoreDetection(
  detected: readonly Labeled[],
  gold: readonly (Labeled & { vendor?: string; aliases?: readonly string[] })[],
  vendorOf: (id: string) => string | undefined,
): DependencyScore {
  /** Every spelling gold accepts, to the entry it belongs to. An id wins over another entry's alias. */
  const accepted = new Map<string, Labeled>();
  for (const entry of gold) for (const alias of entry.aliases ?? []) accepted.set(alias, entry);
  for (const entry of gold) accepted.set(entry.id, entry);
  const goldVendors = new Set(gold.flatMap((entry) => entry.vendor ?? vendorOf(entry.id) ?? []));
  const matched = new Set<string>();
  const score: DependencyScore = {
    truePositives: [],
    falsePositives: [],
    falseNegatives: [],
    vendorOnly: [],
  };
  for (const entry of detected) {
    const hit = accepted.get(entry.id);
    if (hit) {
      // Two spellings of one gold entry are one right answer.
      if (matched.has(hit.id)) continue;
      matched.add(hit.id);
      score.truePositives.push({ id: hit.id, kind: hit.kind });
    } else if (goldVendors.has(entry.id)) score.vendorOnly.push(entry.id);
    else score.falsePositives.push(entry);
  }
  score.falseNegatives = gold
    .filter((entry) => !matched.has(entry.id))
    .map(({ id, kind }) => ({ id, kind }));
  return score;
}

type Tally = { tp: number; fp: number; fn: number };

export type PooledDependencyScore = Tally & {
  /** Null when nothing was detected: there is no precision to report. */
  precision: number | null;
  /** Null when gold is empty. */
  recall: number | null;
  byKind: Record<DependencyKind, Tally>;
};

const ratio = (hit: number, miss: number) => (hit + miss === 0 ? null : hit / (hit + miss));

/** Pool over cases by counting decisions, so a large repository weighs more than a small one. */
export function poolDependencyScores(scores: readonly DependencyScore[]): PooledDependencyScore {
  const byKind = Object.fromEntries(
    DEPENDENCY_KINDS.map((kind) => [kind, { tp: 0, fp: 0, fn: 0 }]),
  ) as Record<DependencyKind, Tally>;
  const total: Tally = { tp: 0, fp: 0, fn: 0 };
  const count = (entries: readonly Labeled[], field: keyof Tally) => {
    for (const { kind } of entries) {
      byKind[kind][field] += 1;
      total[field] += 1;
    }
  };
  for (const score of scores) {
    count(score.truePositives, "tp");
    count(score.falsePositives, "fp");
    count(score.falseNegatives, "fn");
  }
  return {
    ...total,
    precision: ratio(total.tp, total.fp),
    recall: ratio(total.tp, total.fn),
    byKind,
  };
}

/** Whether a pooled score meets the registered criteria. An unmeasurable ratio does not pass. */
export function meetsCriteria(pooled: PooledDependencyScore, criteria: DependencyCriteria): boolean {
  return (
    pooled.precision !== null &&
    pooled.recall !== null &&
    pooled.precision >= criteria.precision &&
    pooled.recall >= criteria.recall
  );
}
