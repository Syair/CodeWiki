/** GET /api/review/diff?session&path — one changed file's diff in the pinned snapshot. */

import { NextResponse } from "next/server";
import { handle, HttpError } from "@/app/api/http-errors";
import { reviewFileDiff } from "@/lib/review/context";
import { requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const params = new URL(req.url).searchParams;
    const session = await requireReviewSession(params.get("session"));
    const diff = await reviewFileDiff(session, params.get("path") ?? "");
    if (!diff) throw new HttpError(404, "That file is not part of this change.");
    return NextResponse.json(diff);
  });
}
