/**
 * The command palette's data source: the whole searchable corpus (page
 * titles, headings, cited references) in one response. Matching happens
 * client-side — the wiki is tens of pages, not thousands.
 */

import { NextResponse } from "next/server";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { buildSearchIndex } from "@/lib/wiki/search-index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const entries = await buildSearchIndex(await getWikiDir(await getTargetCwd()));
  return NextResponse.json({ entries });
}
