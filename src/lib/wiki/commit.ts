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
 */

import { joinPage } from "@/lib/drift/frontmatter";
import type { PageDoc } from "@/lib/wiki/wiki-pages";
import { writePage, deletePage } from "@/lib/wiki/write";
import { writeRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";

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
 */
export async function commitStructuralChange(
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
  return writeRoutingMap(wikiDir);
}
