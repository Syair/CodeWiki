/**
 * GET /api/review/source?session&side&path[&symbol|&lines] — a Source window
 * read from one side of the session's pinned snapshot, never the checkout.
 */

import { NextResponse } from "next/server";
import { handle, HttpError } from "@/app/api/http";
import { reviewSource } from "@/lib/review/context";
import type { ReviewSourceWire } from "@/lib/review/wire";
import { highlightLines } from "@/lib/source/highlight";
import { parseLineRange, type SourceWindowErrorCode } from "@/lib/source/window";
import { requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS: Record<SourceWindowErrorCode, number> = {
  "not-found": 404,
  "is-directory": 400,
  "not-readable": 403,
  "extension-not-allowed": 400,
  "escapes-root": 400,
};

export async function GET(req: Request) {
  return handle(async () => {
    const params = new URL(req.url).searchParams;
    const session = await requireReviewSession(params.get("session"));
    const side = params.get("side") === "before" ? "before" : "head";
    const path = params.get("path");
    if (!path) throw new HttpError(400, "Missing path");
    const result = await reviewSource(session, side, {
      path,
      symbol: params.get("symbol") ?? undefined,
      lines: parseLineRange(params.get("lines")),
    });
    if (!result.ok) throw new HttpError(STATUS[result.code], result.message);
    const body: ReviewSourceWire = { ...result.window, side, linesHtml: await highlightLines(result.window.body, result.window.ext) };
    return NextResponse.json(body);
  });
}
