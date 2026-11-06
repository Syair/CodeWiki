/**
 * The **structural mutation** (merge, re-parent, discard, Refresh Areas): load
 * the corpus under the wiki write lock, decide the change, and commit it as
 * one Publication transaction.
 *
 * The transaction keeps the structural path's load-bearing order: every
 * prior re-read before the first write, all writes *before* any delete, so a
 * crash mid-commit never leaves an inbound link pointing at a page already
 * gone (ADR-0013 — the map is a derived cache, but the pages must stay
 * internally consistent), and one Routing map rebuild, awaited: a structural
 * change lands only intents and removals whose rows await it, since a
 * structural op that silently returned success while leaving a stale map
 * would mislead the caller.
 *
 * The whole section runs under the wiki write lock (ADR-0020), so the rebuilt
 * map is guaranteed to see this change's writes and deletes and no half of a
 * concurrent one.
 */

import { validateForest } from "@/lib/wiki/page/navigation-forest";
import { openWikiTransaction, type PreparedPage } from "./publication";
import { withWikiWrite } from "@/lib/wiki/store/write-lock";
import { forestNodes, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { loadPageDocs, type PageDoc } from "@/lib/wiki/store/wiki-pages";

type StructuralChange = {
  /**
   * Pages to persist. Only **Publication** can mint one of these (ADR-0047), so
   * a structural op cannot hand-stamp a Page on its way to disk: whatever
   * identity, evidence and acceptance policy its intent implies has already
   * been applied, and the transaction accepts nothing else.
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
    return { result, map: await commitChange(wikiDir, change) };
  });
}

/**
 * Commit the structural change. Private, and only reachable from inside
 * {@link withStructuralChange}'s lock: one transaction holding the change's
 * writes and removals, whose commit returns the rebuilt map.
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
): Promise<RoutingMap | null> {
  const transaction = openWikiTransaction(wikiDir, { context: "structural commit" });
  for (const page of change.write ?? []) {
    transaction.write(page);
    if (page.slug === null) {
      throw new Error(
        "A structural write must name the slug it replaces; " +
          "claiming a fresh slug is the content write's job.",
      );
    }
  }
  for (const slug of change.delete ?? []) transaction.delete(slug);
  const { map } = await transaction.commit();
  if (map) reportForestViolations(map);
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
