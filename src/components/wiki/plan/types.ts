/**
 * The client-facing outline contract. The *types* are the lib's own, imported
 * with `import type` — which the compiler erases before bundling, so nothing
 * runtime is pulled into the client (outline-state's only value dependency is
 * the pure `canTransition` anyway). Only the presentation-side helpers (type
 * ordering) live here as values.
 *
 * This used to be a hand-typed shadow of the lib shapes that had to be kept
 * byte-identical by hand; re-exporting the source of truth removes that drift
 * risk, matching the "route contracts are lib types, not hand-typed shadows"
 * direction.
 */

import type { PageType } from "@/lib/wiki/page/schema";
import type { OutlinePhase } from "@/lib/wiki/planning/outline-phase";
import type {
  DraftPage,
  BatchPageStatus,
  BatchPageState,
  CoverageScope,
  OutlineStateSnapshot,
} from "@/lib/wiki/planning/outline-state";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";
import type { TokenUsage, TokenBucket } from "@/lib/agents/token-usage";

export type {
  OutlinePhase,
  DraftPage,
  BatchPageStatus,
  BatchPageState,
  CoverageScope,
  PlanningIntent,
  OutlineStateSnapshot,
  TokenUsage,
  TokenBucket,
};

/**
 * A Planning run started from a scope link (`planUrl`): every intent except
 * the default bootstrap. The workspace skeleton and the auto-start read it as
 * is, so the URL, the pending launch and the start request carry one shape.
 */
export type { ScopedPlanIntent as ScopedPlanLaunch } from "@/lib/wiki/page/page-url";

export const PAGE_TYPE_ORDER: PageType[] = [
  "flow",
  "overview",
  "module",
  "glossary",
];
