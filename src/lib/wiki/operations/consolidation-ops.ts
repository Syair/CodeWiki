/**
 * Consolidation (ADR-0015) as transport-neutral operations. The marker is
 * domain state, not HTTP: every write here advances the project's
 * consolidation marker itself, to the Page count it leaves, so a caller (the
 * app's Consolidate tab today, a CLI tomorrow) cannot apply a pass and forget
 * that it was one. A refusal the caller acts on is an {@link OperationError}.
 */

import { OperationError } from "@/lib/outcome";
import { markConsolidated } from "@/lib/wiki/consolidation/consolidation-marker";
import {
  applyConsolidation,
  type ApplyResults,
  type MergeOp,
  type ReparentOp,
} from "@/lib/wiki/consolidation/consolidate-apply";
import { commitAreaRefresh } from "@/lib/wiki/consolidation/refresh-areas-apply";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { loadOrBuildRoutingMap } from "@/lib/wiki/store/routing-map";
import type { WikiTarget } from "@/lib/wiki/store/target";

type ConsolidationMarker = Awaited<ReturnType<typeof markConsolidated>>;

/**
 * Advance the marker to the wiki's Page count: a dismissal ("mark
 * consolidated") on its own, and the last step of every applied pass. The
 * target's source root is the registered project the marker is kept for.
 */
export async function markConsolidatedOp(target: WikiTarget): Promise<ConsolidationMarker> {
  const map = await loadOrBuildRoutingMap(target.wikiDir);
  return markConsolidated(target.cwd, map.pages.length);
}

/**
 * Apply the reviewed merges and re-parents, then advance the marker. The
 * ordering invariant (merges before reparents) and partial-failure accounting
 * are `applyConsolidation`'s; a partial apply is still a consolidation pass.
 */
export async function applyConsolidationOp(
  target: WikiTarget,
  ops: { merges: MergeOp[]; reparents: ReparentOp[] },
  authority: CallerAuthority,
): Promise<{ results: ApplyResults; marker: ConsolidationMarker }> {
  const results = await applyConsolidation(target.wikiDir, ops, { cwd: target.cwd, authority });
  return { results, marker: await markConsolidatedOp(target) };
}

type CommitInput = Omit<Parameters<typeof commitAreaRefresh>[0], "cwd" | "wikiDir">;

/**
 * Commit a reviewed Refresh Areas proposal, then advance the marker to the
 * Page count the commit left. A name the reviewer must fix is `bad-request`;
 * a stale proposal and a refused Page wrote nothing and are `conflict`, each
 * message saying what to do next.
 */
export async function commitAreaRefreshOp(target: WikiTarget, input: CommitInput) {
  const committed = await commitAreaRefresh({ ...input, cwd: target.cwd, wikiDir: target.wikiDir });
  if (!committed.ok) {
    throw committed.reason === "invalid-names"
      ? new OperationError("bad-request", committed.issues.join("; "))
      : new OperationError("conflict", committed.message);
  }
  return { ...committed, marker: await markConsolidated(target.cwd, committed.pageCount) };
}
