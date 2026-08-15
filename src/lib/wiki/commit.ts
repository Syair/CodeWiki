/**
 * The shared tail of every **structural mutation** (merge, re-parent, discard):
 * persist the changed pages, delete the removed ones, then rebuild the routing
 * map — once, with one failure policy.
 *
 * The ordering is load-bearing: all writes land *before* any delete, so a crash
 * mid-commit never leaves an inbound link pointing at a page already gone
 * (ADR-0013 — the map is a derived cache, but the pages must stay internally
 * consistent). The map rebuild is awaited, not best-effort: a structural op that
 * silently returned success while leaving a stale map would mislead the caller.
 * (Content generation rebuilds best-effort instead — there the generated page is
 * the artifact and the map is secondary; that asymmetry is deliberate.)
 *
 * This is the single home for the `writePage`-loop + `writeRoutingMap` idiom the
 * three structural ops used to each re-hand-roll.
 *
 * The whole tail runs as one critical section under the wiki write lock
 * (ADR-0020), so the rebuilt map is guaranteed to see this change's writes and
 * deletes and no half of a concurrent one.
 */

import { validateForest } from "@/lib/wiki/categories";
import { assertPrepared, type PreparedPage } from "@/lib/wiki/publication";
import { writePage, deletePage } from "@/lib/wiki/write";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { forestNodes, writeRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";

export type StructuralChange = {
  /**
   * Pages to persist. Only **Publication** can mint one of these (ADR-0047), so
   * a structural op cannot hand-stamp a Page on its way to disk: whatever
   * identity, evidence and acceptance policy its intent implies has already
   * been applied. The transaction below stays this module's — the split is
   * between the invariant and the transaction, not between two half-owners.
   */
  write?: PreparedPage[];
  /** Slugs to delete — applied only after every write lands. */
  delete?: string[];
};

/**
 * Apply a structural change: write the changed docs, delete the removed slugs,
 * rebuild and return the routing map. Writes precede deletes (crash-safety); the
 * map rebuild is awaited so a write failure surfaces instead of being swallowed.
 *
 * The rebuilt map is checked against the forest invariants (ADR-0032) and any
 * violation is **reported, not thrown**. Throwing here would refuse nothing —
 * the pages are already on disk by the time the map is rebuilt — and a
 * pre-existing violation (say a Category left empty by an older run) would then
 * block every subsequent structural op. Refusal belongs at the op that would
 * create the violation, which is where the cycle guards live
 * (`applyMerge`/`applyReparent`); this is the backstop that makes a corruption
 * that slipped through *visible* instead of silent.
 */
export async function commitStructuralChange(
  wikiDir: string,
  change: StructuralChange,
): Promise<RoutingMap> {
  return withWikiWrite(wikiDir, () => commitStructuralChangeUnlocked(wikiDir, change));
}

/**
 * Commit the structural tail without acquiring the write lock.
 *
 * Callers that load and mutate a corpus must hold `withWikiWrite` around both
 * the load and this function. Keeping the unlocked primitive separate avoids
 * a second lock-ownership boundary (and makes that ownership visible at the
 * call site) while preserving `commitStructuralChange` as the safe public
 * lock-taking entry point for callers that already have no outer lock.
 */
export async function commitStructuralChangeUnlocked(
  wikiDir: string,
  change: StructuralChange,
): Promise<RoutingMap> {
  // Writes-before-deletes is the load-bearing ordering; within each phase the
  // files are independent (each op touches only its own slug), so the two
  // phases run as parallel batches rather than serial round-trips.
  await Promise.all(
    (change.write ?? []).map((page) => {
      // The type brand survives an object spread, so it alone would let a
      // hand-stamped copy through here. This is the check that holds.
      assertPrepared(page, "structural commit");
      if (page.slug === null) {
        throw new Error(
          "A structural write must name the slug it replaces; " +
            "claiming a fresh slug is the content write's job.",
        );
      }
      return writePage(page.slug, page.source, { wikiDir, overwrite: true });
    }),
  );
  await Promise.all(
    (change.delete ?? []).map((slug) => deletePage(slug, { wikiDir })),
  );
  const map = await writeRoutingMap(wikiDir);
  reportForestViolations(map);
  return map;
}

/** Surface the invariant violations the freshly rebuilt map still carries. */
function reportForestViolations(map: RoutingMap): void {
  const violations = validateForest(forestNodes(map));
  if (violations.length === 0) return;
  console.warn(
    `[commit] structural write left ${violations.length} forest invariant violation(s):\n` +
      violations.map((v) => `  - [${v.rule}] ${v.detail}`).join("\n"),
  );
}
