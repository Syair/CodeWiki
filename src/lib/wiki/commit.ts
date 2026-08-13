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

import { joinPage } from "@/lib/drift/frontmatter";
import { validateForest } from "@/lib/wiki/categories";
import type { PageDoc } from "@/lib/wiki/wiki-pages";
import { writePage, deletePage } from "@/lib/wiki/write";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { forestNodes, writeRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";

export type StructuralChange = {
  /** Page docs whose frontmatter/body changed and must be persisted. */
  write?: PageDoc[];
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
    (change.write ?? []).map((doc) =>
      writePage(doc.slug, joinPage(doc.data, doc.body), {
        wikiDir,
        overwrite: true,
      }),
    ),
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
