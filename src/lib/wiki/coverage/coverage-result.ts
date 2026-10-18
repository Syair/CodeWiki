/**
 * Actual Coverage delta after a scoped Plan batch (COD-73, ADR-0029).
 *
 * Where COD-72 estimates impact from advisory candidate references *before*
 * generation, this measures what actually happened *after*: it recomputes live
 * Coverage from current source and the references the generated pages really
 * wrote, then compares that against the run's snapshotted baseline
 * (`coverageScope`, COD-69).
 *
 * The result stays honest under the messy cases the issue calls out:
 *   - **Partial failure / zero impact** — a target only counts as closed if its
 *     tier is now `documented`; a failed page (or one that documented none of
 *     its targets) simply leaves those targets in `remaining`. No inference from
 *     what *should* have been cited.
 *   - **Overlapping references** — tier is recomputed per file, so a file cited
 *     by several pages is documented once, never double-counted.
 *   - **A changed File universe** — targets that dropped out of the universe
 *     during a long run surface as `vanished` (not silently counted as closed),
 *     and a moved denominator is flagged rather than folded into a percentage.
 *
 * Pure and dependency-free: the op injects the freshly built `CoverageReport`.
 */

import type { CoverageReport } from "./coverage";
import type { CoverageScope } from "@/lib/wiki/planning/outline-state";

export type CoveragePlanResult = {
  /** Target files in the run's snapshotted scope. */
  targetTotal: number;
  /** Targets that are now `documented`. */
  closed: string[];
  /** Targets still `mapped`/`unmapped` (a page failed, or documented none of them). */
  remaining: string[];
  /** Targets that left the File universe during the run (deleted/excluded) — not counted as closed. */
  vanished: string[];
  /** Wiki-wide Documented count at baseline (before). */
  before: number;
  /** Wiki-wide Documented count now (after). */
  after: number;
  /** File-universe size at baseline. */
  baselineFiles: number;
  /** File-universe size now. */
  currentFiles: number;
  /** True when the denominator moved under the run — the headline percentage is not comparable. */
  universeChanged: boolean;
};

/**
 * Compute the actual delta for a scoped run against a freshly built coverage
 * report. `report` must be recomputed *after* the batch reaches its terminal
 * state so it reflects the pages' authoritative references.
 */
export function computeCoveragePlanResult(
  scope: CoverageScope,
  report: CoverageReport,
): CoveragePlanResult {
  const tierByPath = new Map(report.files.map((f) => [f.path, f.tier]));

  const closed: string[] = [];
  const remaining: string[] = [];
  const vanished: string[] = [];

  for (const path of scope.targetFiles) {
    const tier = tierByPath.get(path);
    if (tier === undefined) {
      vanished.push(path);
    } else if (tier === "documented") {
      closed.push(path);
    } else {
      remaining.push(path);
    }
  }

  return {
    targetTotal: scope.targetFiles.length,
    closed,
    remaining,
    vanished,
    before: scope.baseline.documented,
    after: report.totals.documented,
    baselineFiles: scope.baseline.files,
    currentFiles: report.totals.files,
    universeChanged: scope.baseline.files !== report.totals.files,
  };
}
