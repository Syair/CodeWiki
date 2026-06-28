/**
 * POST /api/find-related — Button A retrieval (ADR-0014).
 *
 * Read-only: given selected text (or any query), return the top related pages
 * from the routing map as page refs. No agent spawn, no mutation. This is the
 * "already covered, jump there" half of the selection pair; Button B's expand
 * is the "not covered, generate it" half.
 */

import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { findRelatedHits } from "@/lib/wiki/find-related";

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

  const { wikiDir } = await resolveAppWikiTarget({
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
  });
  const related = await findRelatedHits(wikiDir, query);

  return NextResponse.json({ related });
}
