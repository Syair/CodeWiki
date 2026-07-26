/**
 * The command palette's data source: the whole searchable corpus (page
 * titles, headings, cited references) in one response. Matching happens
 * client-side — the wiki is tens of pages, not thousands.
 *
 * "Tens of pages" is a premise, not a guarantee, and this is the one endpoint
 * that ships the corpus whole, so the two things that keep it honest live here:
 * a hard entry ceiling ({@link MAX_ENTRIES}) and an ETag, so a caller that
 * revalidates instead of re-downloading gets a 304 when nothing was generated
 * since it last looked.
 */

import { createHash } from "node:crypto";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { buildSearchIndex, type SearchEntry } from "@/lib/wiki/search-index";
import { packSearchIndex } from "@/lib/wiki/search-payload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Ceiling on the entries one response carries. Generous — the current corpus is
 * two orders of magnitude below it — but finite: the palette holds the whole
 * index in memory and scores every entry per keystroke, so an unbounded wiki
 * must degrade the index rather than the interaction.
 */
const MAX_ENTRIES = 20_000;

/**
 * Trim an oversized index, shedding the long tail first: `reference` rows
 * outnumber pages and headings by an order of magnitude and are the least
 * likely target of a search, so a truncated index still answers "which page?".
 * `truncated` rides along so a caller can say so rather than silently miss.
 */
function bound(entries: SearchEntry[]): { entries: SearchEntry[]; truncated: boolean } {
  if (entries.length <= MAX_ENTRIES) return { entries, truncated: false };
  const primary = entries.filter((entry) => entry.kind !== "reference");
  const references = entries.filter((entry) => entry.kind === "reference");
  return { entries: [...primary, ...references].slice(0, MAX_ENTRIES), truncated: true };
}

export async function GET(req: Request) {
  const { wikiDir } = await resolveAppWikiTarget();
  const { entries, truncated } = bound(await buildSearchIndex(wikiDir));

  const body = JSON.stringify({ index: packSearchIndex(entries), truncated });
  const etag = `"${createHash("sha1").update(body).digest("base64url")}"`;
  // `no-cache` = store it, but revalidate every time. The palette wants a fresh
  // corpus on every open (pages may have been generated since), which this
  // preserves — an unchanged corpus just costs a 304 instead of the whole blob.
  const cacheControl = "private, no-cache";

  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": cacheControl },
    });
  }

  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ETag: etag,
      "Cache-Control": cacheControl,
    },
  });
}
