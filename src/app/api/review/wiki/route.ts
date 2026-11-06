/**
 * GET /api/review/wiki?session&candidate — the Pages that described a
 * candidate at the snapshot's wiki version, with each shown Reference's
 * citation status (ADR-0070).
 */

import { NextResponse } from "next/server";
import { handle } from "@/app/api/http-errors";
import { candidateWikiContext } from "@/lib/review/context";
import type { ReviewWikiWire } from "@/lib/review/wire";
import { requireCandidate, requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const params = new URL(req.url).searchParams;
    const session = await requireReviewSession(params.get("session"));
    const candidate = requireCandidate(session, params.get("candidate"));
    const body: ReviewWikiWire = { candidate: candidate.id, pages: await candidateWikiContext(session, candidate) };
    return NextResponse.json(body);
  });
}
