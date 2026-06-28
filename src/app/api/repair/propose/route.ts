/**
 * Repair proposals for a page's Broken references (the [Investigate]
 * surface's data source). Read-only: searching the tree proposes anchors but
 * changes nothing; the user accepts one via POST /api/repair/apply.
 */

import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { proposeRepairsForPage } from "@/lib/drift";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug");
  if (!slug) return new Response("Missing slug", { status: 400 });

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const result = await proposeRepairsForPage(slug, cwd, wikiDir);
  if (!result) {
    return new Response("Page not found or has no parseable frontmatter", {
      status: 404,
    });
  }
  return NextResponse.json(result);
}
