/**
 * The command palette's data source: the whole searchable corpus (page
 * titles, headings, cited references) in one response. Matching happens
 * client-side — the wiki is tens of pages, not thousands.
 *
 * "Tens of pages" is a premise, not a guarantee, and this is the one endpoint
 * that ships the corpus whole, so the two things that keep it honest live here:
 * a hard entry ceiling and serialized-byte ceiling, plus an ETag so a caller
 * that revalidates instead of re-downloading gets a 304 when nothing changed.
 */

import { etagJson, handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { buildSearchIndex } from "@/lib/wiki/search/search-index";
import type { SearchEntry } from "@/lib/wiki/search/search-payload";
import { packSearchIndex } from "@/lib/wiki/search/search-payload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Ceiling on the entries one response carries. Generous — the current corpus is
 * two orders of magnitude below it — but finite: the palette holds the whole
 * index in memory and scores every entry per keystroke, so an unbounded wiki
 * must degrade the index rather than the interaction.
 */
const MAX_SEARCH_INDEX_ENTRIES = 20_000;
/** Hard ceiling for the complete JSON response, including wrapper metadata. */
export const MAX_SEARCH_INDEX_PAYLOAD_BYTES = 512 * 1024;

/**
 * Trim an oversized index, shedding the long tail first: `reference` rows
 * outnumber pages and headings by an order of magnitude and are the least
 * likely target of a search, so a truncated index still answers "which page?".
 * `truncated` rides along so clients can distinguish a bounded response.
 */
function priorityOrder(entries: SearchEntry[]): SearchEntry[] {
  return [
    ...entries.filter((entry) => entry.kind === "page"),
    ...entries.filter((entry) => entry.kind === "heading"),
    ...entries.filter((entry) => entry.kind === "reference"),
  ];
}

function serialize(entries: SearchEntry[], truncated: boolean): string {
  return JSON.stringify({ index: packSearchIndex(entries), truncated });
}

/** Apply both cardinality and exact serialized-byte limits deterministically. */
function boundedBody(entries: SearchEntry[]): string {
  let candidates = entries;
  let truncated = false;
  if (entries.length > MAX_SEARCH_INDEX_ENTRIES) {
    candidates = priorityOrder(entries).slice(0, MAX_SEARCH_INDEX_ENTRIES);
    truncated = true;
  }

  let body = serialize(candidates, truncated);
  if (Buffer.byteLength(body, "utf8") <= MAX_SEARCH_INDEX_PAYLOAD_BYTES) {
    return body;
  }

  // The byte ceiling is content-sensitive, so find the largest deterministic
  // priority prefix that fits. Binary search keeps serialization O(log N), not
  // one full repack per entry.
  const ordered = priorityOrder(candidates);
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const attempt = serialize(ordered.slice(0, middle), true);
    if (Buffer.byteLength(attempt, "utf8") <= MAX_SEARCH_INDEX_PAYLOAD_BYTES) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  body = serialize(ordered.slice(0, low), true);
  return body;
}

export async function GET(req: Request) {
  return handle(async () => {
    const { wikiDir } = await requireProjectTarget({
      cwd: new URL(req.url).searchParams.get("cwd") ?? undefined,
    });
    // Revalidated on every open: the palette wants a fresh corpus (pages may
    // have been generated since), and an unchanged one costs a 304.
    return etagJson(req, boundedBody(await buildSearchIndex(wikiDir)));
  }, "api/search-index");
}
