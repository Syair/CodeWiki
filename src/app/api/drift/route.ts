/**
 * On-demand drift check for one page (ADR-0002 "check all" / re-check
 * surface). The reader computes drift server-side on navigation; this route
 * exists for explicit re-checks without a full page reload, and for
 * inspecting drift from the command line.
 */

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { readPage } from "@/lib/wiki/read";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { sweepDrift } from "@/lib/drift";
import { jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);

  // ?all=1 — the "check all" rollup that feeds the sidebar freshness dots and
  // the graph's drift overlay.
  if (url.searchParams.get("all") === "1") {
    const { cwd, wikiDir } = await resolveAppWikiTarget();
    // The cached sweep is what makes the repeat case cheap on the *compute*
    // side: the full tree-sitter sweep re-runs only when the repo or a page
    // actually changed, and concurrent callers (sidebar + drift page on a hard
    // load) share one run. The ETag below still saves the response bytes.
    const sweep = await sweepDrift({
      cwd,
      wikiDir,
      selection: { kind: "all" },
      cached: true,
    });
    const pages = sweep.ok ? sweep.pages.map(({ slug, state }) => ({ slug, state })) : [];
    // The rollup grows with the wiki and both callers refetch it — the sidebar on
    // every page-set change, the overlay on every enable — while the answer only
    // moves when a page or the code under it changes. An ETag makes the repeat
    // case a 304 (AUD-014). Callers must fetch with `cache: "no-cache"`, not
    // `no-store`, or the browser never sends If-None-Match and this is dead code.
    const body = JSON.stringify({ pages });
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

  const slug = url.searchParams.get("slug");
  if (!slug) return jsonError("Missing slug", 400);

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  if (!(await readPage(slug, wikiDir))) return jsonError("Page not found", 404);

  const sweep = await sweepDrift({ cwd, wikiDir, selection: { kind: "slugs", slugs: [slug] } });
  const row = sweep.ok ? sweep.pages[0] : undefined;
  // The sweep drops a Page whose fence will not parse — it cites nothing, so
  // drift has nothing to say about it and format health owns the failure.
  if (!row) {
    return NextResponse.json({
      slug,
      state: "unknown",
      refs: [],
      error: "Page frontmatter could not be parsed.",
    });
  }
  return NextResponse.json({
    slug,
    generated_at_sha: row.generated_at_sha,
    state: row.state,
    refs: row.refs,
  });
}
