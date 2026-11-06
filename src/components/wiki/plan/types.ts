/**
 * The client-facing outline contract. The *types* are the lib's own, imported
 * with `import type` — which the compiler erases before bundling, so nothing
 * runtime is pulled into the client (outline-state's only value dependency is
 * the pure `canTransition` anyway). Only the presentation-side helpers (type
 * ordering, reference formatting) live here as values.
 *
 * This used to be a hand-typed shadow of the lib shapes that had to be kept
 * byte-identical by hand; re-exporting the source of truth removes that drift
 * risk, matching the "route contracts are lib types, not hand-typed shadows"
 * direction.
 */

import type { PageType } from "@/lib/wiki/schema";
import type { CandidateReference } from "@/lib/wiki/outline-schema";
import { refLabel } from "@/components/wiki/vocab";
import type {
  OutlinePhase,
  DraftPage,
  BatchPageStatus,
  BatchPageState,
  CoverageScope,
  PlanningScope,
  OutlineStateSnapshot,
} from "@/lib/wiki/outline-state";
import type { PlanningIntent } from "@/lib/wiki/planning-contract";
import type { TokenUsage, TokenBucket } from "@/lib/agents/token-usage";

export type {
  CandidateReference,
  OutlinePhase,
  DraftPage,
  BatchPageStatus,
  BatchPageState,
  CoverageScope,
  PlanningIntent,
  PlanningScope,
  OutlineStateSnapshot,
  TokenUsage,
  TokenBucket,
};

/**
 * A Planning run started from a scope link (`planUrl`): every intent except
 * the default bootstrap. The workspace skeleton and the auto-start read it as
 * is, so the URL, the pending launch and the start request carry one shape.
 */
export type { ScopedPlanIntent as ScopedPlanLaunch } from "@/lib/wiki/page-url";

export const PAGE_TYPE_ORDER: PageType[] = [
  "flow",
  "overview",
  "module",
  "glossary",
];

/**
 * Format a candidate reference for display. A CandidateReference is a Reference
 * without the optional hash fields, so this delegates to the one home for that
 * formatting ({@link refLabel} in vocab.ts) rather than keeping a second copy.
 */
export function formatReference(ref: CandidateReference): string {
  return refLabel(ref);
}
