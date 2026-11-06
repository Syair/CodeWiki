/**
 * POST /api/find-related — Button A retrieval (ADR-0014).
 *
 * Retrieval-only: given selected text (or any query), return the top related
 * pages from the routing map as page refs. No agent spawn, no page or derived
 * index written — a missing/stale map is rebuilt ephemerally. This is the
 * "already covered, jump there" half of the selection pair; Button B's expand
 * is the "not covered, generate it" half.
 */

import { NextResponse } from "next/server";
import { findRelatedHits } from "@/lib/wiki/search/find-related";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<{ query?: unknown; cwd?: unknown }>(req);

    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query) throw new HttpError(400, "Missing query");

    // A wire-supplied `cwd` picks the wiki this reads — so it must be a
    // registered project even though this read never writes the map.
    const { wikiDir } = await requireProjectTarget({
      cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    });
    const related = await findRelatedHits(wikiDir, query);

    return NextResponse.json({ related });
  });
}
