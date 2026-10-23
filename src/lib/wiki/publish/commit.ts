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

import { validateForest } from "@/lib/wiki/coverage/categories";
import {
  assertPrepared,
  assertPriorStands,
  persistPolicyWrites,
  writePreparedAt,
  type PreparedPage,
} from "./publication";
import type { PolicyWrites } from "@/lib/wiki/runtime/policy";
import { deletePage } from "@/lib/wiki/page/write";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";
import { forestNodes, writeRoutingMap, type RoutingMap } from "@/lib/wiki/page/routing-map";
import { loadPageDocs, type PageDoc } from "@/lib/wiki/page/wiki-pages";
import { ensureWikiDirHygieneBestEffort } from "@/lib/wiki/runtime/wiki-dir-hygiene";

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

/** What a structural body decided to do, and what it wants to tell its caller. */
export type StructuralOutcome<T> = { change: StructuralChange; result: T };

/**
 * The one structural write: load the corpus, mutate it, commit — inside a
 * single wiki write-lock boundary.
 *
 * The snapshot `body` mutates is read *after* the lock is held, which is the
 * whole point (COD-180). Callers used to choose between a locking
 * `commitStructuralChange` and an unlocked twin, guided by a comment about
 * which one they were entitled to; the wrong choice was a stale-snapshot lost
 * update, and nothing in the types said so. Here the corpus can only be
 * obtained from inside the lock and the commit can only happen on the way out,
 * so committing a mutation derived from a pre-lock read is unrepresentable.
 *
 * The lock is re-entrant, so nesting one structural write inside another is
 * one critical section, not a deadlock. An empty change commits nothing and
 * returns a null map — a body that decided against every op should not
 * republish the Routing map.
 */
export async function withStructuralChange<T>(
  wikiDir: string,
  body: (pages: PageDoc[]) => Promise<StructuralOutcome<T>>,
): Promise<{ result: T; map: RoutingMap | null }> {
  return withWikiWrite(wikiDir, async () => {
    const { change, result } = await body(await loadPageDocs(wikiDir));
    const empty = (change.write?.length ?? 0) === 0 && (change.delete?.length ?? 0) === 0;
    return { result, map: empty ? null : await commitChange(wikiDir, change) };
  });
}

/**
 * Commit the structural tail. Private, and only reachable from inside
 * {@link withStructuralChange}'s lock: writes the changed docs, persists the
 * policy their anchor detected, deletes the removed slugs, rebuilds and returns
 * the routing map. Writes precede deletes (crash-safety); the map rebuild is
 * awaited so a write failure surfaces instead of being swallowed.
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
async function commitChange(
  wikiDir: string,
  change: StructuralChange,
): Promise<RoutingMap> {
  const writes = change.write ?? [];
  for (const page of writes) {
    // The type brand survives an object spread, so it alone would let a
    // hand-stamped copy through here. This is the check that holds.
    assertPrepared(page, "structural commit");
    if (page.slug === null) {
      throw new Error(
        "A structural write must name the slug it replaces; " +
          "claiming a fresh slug is the content write's job.",
      );
    }
  }
  // Every Page is re-read before the first write, as publish() re-reads its
  // one: a structural change is judged against the corpus this section
  // loaded (Monotone capture's I6 among the judgments, ADR-0059), and the
  // lock that was meant to keep it current degrades to none when another
  // writer holds it too long. Checking all first keeps the change
  // all-or-nothing: a moved Page, or a file standing where a create meant
  // to go, refuses the whole change before anything lands.
  await Promise.all(writes.map((page) => assertPriorStands(page, wikiDir)));
  // Writes-before-deletes is the load-bearing ordering; within each phase the
  // files are independent (each op touches only its own slug), so the two
  // phases run as parallel batches rather than serial round-trips.
  await Promise.all(writes.map((page) => writePreparedAt(page, wikiDir, "structural commit")));
  // Once for the whole change, and only after every write landed: a batch
  // that threw above persists nothing (ADR-0059). Its Pages share one anchor,
  // so the union is that anchor's writes.
  const policyWrites: PolicyWrites = Object.assign(
    {},
    ...writes.map((page) => page.policyWrites),
  );
  await persistPolicyWrites(wikiDir, policyWrites, "structural commit");
  await Promise.all(
    (change.delete ?? []).map((slug) => deletePage(slug, { wikiDir })),
  );
  // The structural integrator is a Publication write too, so it keeps the
  // wiki dir's git rules in place before the rebuild writes under `.cache/`
  // (ADR-0023 amendment).
  await ensureWikiDirHygieneBestEffort(wikiDir, "structural commit");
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
