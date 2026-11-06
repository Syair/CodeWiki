/**
 * On-demand drift check for one page (ADR-0002 "check all" / re-check
 * surface). The reader computes drift server-side on navigation; this route
 * exists for explicit re-checks without a full page reload, and for
 * inspecting drift from the command line.
 */

import { NextResponse } from "next/server";
import { readPage } from "@/lib/wiki/store/read";
import { sweepDrift } from "@/lib/wiki/freshness/sweep";
import { etagJson, handle, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const target = await requireProjectTarget({ cwd: url.searchParams.get("cwd") ?? undefined });

    // ?all=1 — the "check all" rollup that feeds the sidebar freshness dots and
    // the graph's drift overlay.
    if (url.searchParams.get("all") === "1") {
      // The cached sweep is what makes the repeat case cheap on the *compute*
      // side: the full tree-sitter sweep re-runs only when the repo or a page
      // actually changed, and concurrent callers (sidebar + drift page on a hard
      // load) share one run. The ETag saves the response bytes: the rollup grows
      // with the wiki and both callers refetch it, while the answer only moves
      // when a page or the code under it changes (AUD-014).
      const sweep = await sweepDrift({
        target,
        selection: { kind: "all" },
        cached: true,
      });
      const pages = sweep.ok ? sweep.pages.map(({ slug, state }) => ({ slug, state })) : [];
      return etagJson(req, JSON.stringify({ pages }));
    }

    const slug = url.searchParams.get("slug");
    if (!slug) return jsonError("Missing slug", 400);
    if (!(await readPage(slug, target.wikiDir))) return jsonError("Page not found", 404);

    const sweep = await sweepDrift({ target, selection: { kind: "slugs", slugs: [slug] } });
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
  }, "api/drift");
}
