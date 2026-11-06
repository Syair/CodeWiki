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
import { z } from "zod";
import { findRelatedHits } from "@/lib/wiki/search/find-related";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  query: z.string().trim().min(1, "Missing query"),
});

export async function POST(req: Request) {
  return handle(async () => {
    const { query } = await parseBody(req, BodySchema);
    const { wikiDir } = await requireProjectTarget();
    const related = await findRelatedHits(wikiDir, query);

    return NextResponse.json({ related });
  });
}
