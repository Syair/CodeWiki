/**
 * /api/review — open, read and close a **Review** session (ADR-0072).
 *
 * POST pins a Review snapshot of the current project and discovers its
 * candidates; GET re-reads a session; DELETE closes it and removes its
 * worktrees. Nothing here writes the project's code, Pages, Routing map or
 * branches. The session id is the only handle later requests carry, so they
 * read the pinned snapshot even if the project or its HEAD has moved.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { closeReviewSession, createReviewSession } from "@/lib/review/session";
import { ReviewSnapshotError, type ReviewSnapshotErrorCode } from "@/lib/review/snapshot";
import { requireReviewSession, reviewPayload } from "./session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS: Record<ReviewSnapshotErrorCode, number> = {
  "not-a-repository": 409,
  "not-a-revision": 400,
  "no-merge-base": 422,
  "several-merge-bases": 422,
  shallow: 422,
  "checkout-failed": 500,
  cancelled: 499,
};

const Ref = z.string().trim().min(1);

const BodySchema = z.discriminatedUnion("comparison", [
  z.object({ comparison: z.literal("branch"), base: Ref, head: Ref }),
  z.object({ comparison: z.literal("commits"), before: Ref, head: Ref }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    const request = await parseBody(req, BodySchema);
    const target = await requireProjectTarget();
    try {
      const session = await createReviewSession(target, request, { signal: req.signal });
      return NextResponse.json(reviewPayload(session));
    } catch (err) {
      if (err instanceof ReviewSnapshotError) throw new HttpError(STATUS[err.code], err.message);
      throw err;
    }
  });
}

export async function GET(req: Request) {
  return handle(async () => {
    const session = await requireReviewSession(new URL(req.url).searchParams.get("session"));
    return NextResponse.json(reviewPayload(session));
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("session");
    return NextResponse.json({ closed: id ? await closeReviewSession(id) : false });
  });
}
