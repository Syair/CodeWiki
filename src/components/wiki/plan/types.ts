/**
 * The client-facing outline contract. The *types* are the lib's own, imported
 * with `import type` — which the compiler erases before bundling, so nothing
 * runtime is pulled into the client (outline-state's only value dependency is
 * the pure `canTransition` anyway). Only the presentation-side helpers (type
 * ordering, reference formatting, terminal-phase test) live here as values.
 *
 * This used to be a hand-typed shadow of the lib shapes that had to be kept
 * byte-identical by hand; re-exporting the source of truth removes that drift
 * risk, matching the "route contracts are lib types, not hand-typed shadows"
 * direction.
 */

import type { PageType } from "@/lib/wiki/page/schema";
import type { CandidateReference } from "@/lib/wiki/planning/outline-schema";
import { refLabel } from "@/components/wiki/vocab";
import type {
  OutlinePhase,
  DraftPage,
  BatchPageStatus,
  BatchPageState,
  CoverageScope,
  PlanningIntent,
  PlanningScope,
  OutlineStateSnapshot,
} from "@/lib/wiki/planning/outline-state";
import type { TokenUsage, TokenBucket } from "@/lib/wiki/runtime/token-usage";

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

export function isTerminalPhase(phase: OutlinePhase): boolean {
  return phase === "idle" || phase === "summary" || phase === "error";
}
