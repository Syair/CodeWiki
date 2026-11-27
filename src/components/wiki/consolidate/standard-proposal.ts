import type { DecisionReviewReport } from "@/lib/decisions/report";
/**
 * The vocabulary Standard Consolidation's shell and its views both need: how a
 * proposed move is keyed, how a judge verdict joins to it, and which rows a
 * fresh proposal arrives pre-checked with.
 *
 * Kept out of the view files because the selection set lives in the shell while
 * the rows that read it live elsewhere — a key scheme duplicated across that
 * boundary is exactly how a verdict starts landing on the wrong row.
 */

import type {
  EnrichedMerge,
  EnrichedReparent,
} from "@/lib/wiki/consolidation/consolidate";
import type { CandidateVerdict } from "@/lib/wiki/consolidation/consolidate-judge";
import type { ConsolidationView } from "@/lib/wiki/consolidation/consolidate-wire";

type Merge = EnrichedMerge;
type Reparent = EnrichedReparent;
/** What GET /api/consolidate returns — the lib types are the contract. */
export type Data = ConsolidationView;

/**
 * A row's key is the *move* it proposes — subject and destination — not the
 * subject alone. The judge re-derives the proposal from live state, so a key
 * that named only the page would let a verdict about "file P under X" attach
 * to a displayed row proposing "file P under Y". With the destination in the
 * key, a candidate that changed underneath the view simply stays unjudged.
 */
export const mergeKey = (m: Merge) => `m:${m.dissolve.id}->${m.keep.id}`;
export const reparentKey = (r: Reparent) => `r:${r.page.id}->${r.newParent.id}`;
/** Verdicts join to rows by the same key scheme the selection set uses. */
export const verdictKey = (v: CandidateVerdict) =>
  `${v.kind === "merge" ? "m" : "r"}:${v.id}->${v.target}`;

export type JudgeState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "error"; message: string }
  | { kind: "done"; verdicts: Map<string, CandidateVerdict>; decision?: DecisionReviewReport };

/**
 * Pre-check merges and only the *confident* re-parents (≥0.6). Weaker
 * re-parent suggestions are listed but left unchecked for the user to approve
 * deliberately. A merge that cannot move its dissolved Page's State charts is
 * left unchecked too: applying it would be refused.
 */
export function defaultSelection(data: Data): Set<string> {
  return new Set([
    ...data.proposal.merges.filter((m) => !m.stateCharts?.blocked).map(mergeKey),
    ...data.proposal.reparents.filter((r) => r.confident).map(reparentKey),
  ]);
}

export function selectedOps(data: Data, selected: Set<string>): {
  merges: { keep: string; dissolve: string }[];
  reparents: { page: string; newParent: string }[];
} {
  return {
    merges: data.proposal.merges
      .filter((m) => selected.has(mergeKey(m)))
      .map((m) => ({ keep: m.keep.id, dissolve: m.dissolve.id })),
    reparents: data.proposal.reparents
      .filter((r) => selected.has(reparentKey(r)))
      .map((r) => ({ page: r.page.id, newParent: r.newParent.id })),
  };
}
