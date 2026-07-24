/**
 * POST /api/find-related — Button A retrieval (ADR-0014).
 *
 * Retrieval-only: given selected text (or any query), return the top related
 * pages from the routing map as page refs. No agent spawn, no page written —
 * though `findRelatedHits` goes through the routing map's load-or-build, which
 * persists a missing `index.json` (COD-47). This is the "already covered, jump
 * there" half of the selection pair; Button B's expand is the "not covered,
 * generate it" half.
 */

import { NextResponse } from "next/server";
import { findRelatedHits } from "@/lib/wiki/find-related";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<{ query?: unknown; cwd?: unknown }>(req);

    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query) throw new HttpError(400, "Missing query");

    // A wire-supplied `cwd` picks the wiki this reads (and, via the routing
    // map's load-or-build, may write) — so it must be a registered project.
    const { wikiDir } = await requireProjectTarget({
      cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    });
    const related = await findRelatedHits(wikiDir, query);

    return NextResponse.json({ related });
  });
}
