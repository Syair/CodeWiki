/**
 * On-demand drift check for one page (ADR-0002 "check all" / re-check
 * surface). The reader computes drift server-side on navigation; this route
 * exists for explicit re-checks without a full page reload, and for
 * inspecting drift from the command line.
 */

import { NextResponse } from "next/server";
import { readPage } from "@/lib/wiki/read";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { splitPage } from "@/lib/drift/frontmatter";
import { checkAllPages, checkPageDrift } from "@/lib/drift";
import { jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);

  // ?all=1 — the "check all" rollup that feeds the sidebar freshness dots.
  if (url.searchParams.get("all") === "1") {
    const { cwd, wikiDir } = await resolveAppWikiTarget();
    const pages = await checkAllPages(cwd, wikiDir);
    return NextResponse.json({ pages });
  }

  const slug = url.searchParams.get("slug");
  if (!slug) return jsonError("Missing slug", 400);

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(slug, wikiDir);
  if (!raw) return jsonError("Page not found", 404);

  const page = splitPage(raw.source);
  if (!page) {
    return NextResponse.json({
      slug,
      state: "unknown",
      refs: [],
      error: "Page frontmatter could not be parsed.",
    });
  }

  const report = await checkPageDrift(page.frontmatter, cwd);
  return NextResponse.json({
    slug,
    generated_at_sha: page.frontmatter.generated_at_sha,
    ...report,
  });
}
