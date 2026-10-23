/**
 * Estimated Coverage impact for a Plan review (COD-72, ADR-0029).
 *
 * A *planning aid*, never an accounting claim. Each proposal carries advisory
 * `candidate_references` (ADR-0011) — the outline agent's guess at what the page
 * will cite. Intersecting those guesses with the run's snapshotted target files
 * (`coverageScope.targetFiles`, COD-69) tells the reviewer, before spending
 * agent time, which gaps a proposal would *likely* move to Documented and which
 * targets no kept proposal touches.
 *
 * This is deliberately separate from the authoritative post-generation delta
 * (COD-73), which recomputes live Coverage from the references the pages
 * actually wrote. Candidate references are advisory and may not survive
 * generation, so nothing here is a guarantee — the UI labels it "estimated".
 *
 * Pure and dependency-free so it unit-tests directly and runs unchanged in the
 * client `ReviewView`.
 */

import type { CandidateReference } from "@/lib/wiki/planning/outline-schema";
import type { ProposalEvidence } from "@/lib/wiki/planning/proposal-evidence";

/** A proposal reduced to the fields the estimate needs. */
export type EstimateProposal = {
  id: string;
  candidate_references: readonly CandidateReference[];
  evidence?: Pick<ProposalEvidence, "targetFiles">;
};

export type PlanImpactEstimate = {
  /** Per-kept-proposal: the distinct target files its candidate refs touch. */
  perProposal: Record<string, string[]>;
  /** Union of target files addressed by kept proposals — deduped, so a file cited by two proposals counts once. */
  addressed: string[];
  /** Target files no kept proposal addresses. */
  unaddressed: string[];
  /** Estimated documented-file gain = |addressed|. */
  estimatedGain: number;
  /** Total target files in scope (the denominator). */
  targetTotal: number;
  /** Distinct Areas the addressed target files belong to (COD-94 breadth; empty without `targetAreas`). */
  areasAddressed: string[];
  /** Kept proposals whose addressed targets span more than one Area — cross-Area Flows (COD-94). */
  crossAreaFlows: number;
};

/**
 * The distinct target files a single proposal's candidate references touch.
 * Every candidate-reference kind (symbol/lines/file) carries a `path`; we key
 * on that. Deduped, so citing the same file twice counts once. Order follows
 * `targetFiles` (the ranked scope) for stable display.
 */
export function proposalTargetHits(
  candidateReferences: readonly CandidateReference[],
  targetFiles: readonly string[],
  explicitTargets?: readonly string[],
): string[] {
  if (explicitTargets) {
    const explicit = new Set(explicitTargets);
    return targetFiles.filter((file) => explicit.has(file));
  }
  if (candidateReferences.length === 0 || targetFiles.length === 0) return [];
  const cited = new Set(candidateReferences.map((r) => r.path));
  return targetFiles.filter((f) => cited.has(f));
}

/**
 * Estimate the plan-level impact of the currently kept proposals against the
 * snapshotted target files. `keptIds` is the set of proposal ids the reviewer
 * still intends to generate (unchecked rows are excluded), so the estimate
 * updates as the selection changes.
 */
export function estimatePlanImpact(
  proposals: readonly EstimateProposal[],
  keptIds: ReadonlySet<string>,
  targetFiles: readonly string[],
  targetAreas?: Readonly<Record<string, string>>,
): PlanImpactEstimate {
  const perProposal: Record<string, string[]> = {};
  const addressed = new Set<string>();
  const areasAddressed = new Set<string>();
  let crossAreaFlows = 0;

  for (const p of proposals) {
    if (!keptIds.has(p.id)) continue;
    const hits = proposalTargetHits(
      p.candidate_references,
      targetFiles,
      p.evidence?.targetFiles,
    );
    perProposal[p.id] = hits;
    for (const f of hits) addressed.add(f);

    // A kept proposal whose addressed targets span >1 Area is a cross-Area Flow.
    if (targetAreas) {
      const areas = new Set<string>();
      for (const f of hits) {
        const a = targetAreas[f];
        if (a) {
          areas.add(a);
          areasAddressed.add(a);
        }
      }
      if (areas.size > 1) crossAreaFlows += 1;
    }
  }

  const unaddressed = targetFiles.filter((f) => !addressed.has(f));
  return {
    perProposal,
    addressed: targetFiles.filter((f) => addressed.has(f)),
    unaddressed,
    estimatedGain: addressed.size,
    targetTotal: targetFiles.length,
    areasAddressed: [...areasAddressed].sort(),
    crossAreaFlows,
  };
}
