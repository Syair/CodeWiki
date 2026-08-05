/**
 * The drift dashboard's rows, narrowed to what it actually renders.
 *
 * A sweep row carries every Reference of every page, each with its captured
 * `body_hash`/`signature_hash` — 64-hex strings the dashboard never displays,
 * on citations it never lists (only non-fresh references appear, behind an
 * expander). On a mostly-fresh wiki those dominate an RSC payload that is
 * serialized, transferred, and parsed on every dashboard load.
 *
 * The roll-up runs over the *full* reference set inside the sweep, so
 * narrowing here cannot move a page's reported state; the counts the UI shows
 * come from the surviving non-fresh refs, exactly as they did before.
 *
 * Projects into fresh objects rather than editing in place: these rows come
 * from the shared sweep cache, which every consumer treats as immutable.
 */

import type { PageDriftDetail } from "@/lib/drift";
import type { Reference } from "@/lib/wiki/schema";

/** Just the fields `refLabel` renders — drift evidence is not display data. */
function displayRef(ref: Reference): Reference {
  if (ref.kind === "symbol") {
    return { kind: "symbol", path: ref.path, symbol: ref.symbol };
  }
  if (ref.kind === "lines") {
    return { kind: "lines", path: ref.path, lines: ref.lines };
  }
  return { kind: "file", path: ref.path };
}

export function driftDashboardPages(
  pages: readonly PageDriftDetail[],
): PageDriftDetail[] {
  return pages.map((page) => ({
    ...page,
    refs: page.refs
      .filter((r) => r.status !== "fresh")
      .map((r) => ({ status: r.status, reason: r.reason, ref: displayRef(r.ref) })),
  }));
}
