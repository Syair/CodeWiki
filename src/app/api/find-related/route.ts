/**
 * POST /api/find-related — Button A retrieval (ADR-0014).
 *
 * Read-only: given selected text (or any query), return the top related pages
 * from the routing map as page refs. No agent spawn, no mutation. This is the
 * "already covered, jump there" half of the selection pair; Button B's expand
 * is the "not covered, generate it" half.
 */

import { NextResponse } from "next/server";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { loadRoutingMap, writeRoutingMap } from "@/lib/wiki/routing-map";
import { findRelated } from "@/lib/wiki/expand";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { query?: unknown; cwd?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return NextResponse.json({ error: "Missing query" }, { status: 400 });

  const cwd = typeof body.cwd === "string" ? body.cwd : await getTargetCwd();
  const wikiDir = await getWikiDir(cwd);
  const map = (await loadRoutingMap(wikiDir)) ?? (await writeRoutingMap(wikiDir));

  const related = findRelated(map, query, { limit: 8 }).map(({ entry, score }) => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: `/wiki/${entry.slug}`,
    score,
  }));

  return NextResponse.json({ related });
}
