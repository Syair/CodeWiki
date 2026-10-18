/**
 * GET /api/search-body?q=… — **Page-body search** (`body-search.ts`).
 *
 * The palette's sibling to `/api/search-index`, and deliberately its opposite
 * shape. That route ships the whole metadata corpus once per open and lets the
 * client rescore it per keystroke; the prose behind it is several times larger
 * than the cap that makes shipping possible, so this one keeps the corpus
 * server-side and answers one query at a time. Parsing is cached across
 * requests, so a query costs a scan (single-digit milliseconds), not a reload.
 *
 * Read-only: it resolves the app's current WikiTarget and never materializes a
 * missing wiki — a wiki that has not been generated simply has no prose to
 * match, which is an empty result, not an error.
 */

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import {
  bodyQueryTokens,
  pageBodyHits,
  MAX_BODY_QUERY_CHARS,
} from "@/lib/wiki/search/body-search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Pages one query answers with. Smaller than the palette's own result budget:
 * these rows carry a snippet each, and a prose result the reader has to scroll
 * past is not recall, it is a second search.
 */
export const MAX_BODY_RESULTS = 6;

export async function GET(req: Request) {
  const query = (new URL(req.url).searchParams.get("q") ?? "").slice(
    0,
    MAX_BODY_QUERY_CHARS,
  );
  if (bodyQueryTokens(query).length === 0) {
    return NextResponse.json({ hits: [] });
  }

  const { wikiDir } = await resolveAppWikiTarget();
  const hits = await pageBodyHits(wikiDir, query, { limit: MAX_BODY_RESULTS });
  const body = JSON.stringify({ hits });

  // Same contract as /api/search-index: store it, but revalidate every time.
  // Typing backwards over a query re-issues a request this turns into a 304.
  const etag = `"${createHash("sha1").update(body).digest("base64url")}"`;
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
