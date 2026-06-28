/**
 * The command palette's data source: the whole searchable corpus (page
 * titles, headings, cited references) in one response. Matching happens
 * client-side — the wiki is tens of pages, not thousands.
 */

import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { buildSearchIndex } from "@/lib/wiki/search-index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { wikiDir } = await resolveAppWikiTarget();
  const entries = await buildSearchIndex(wikiDir);
  return NextResponse.json({ entries });
}
