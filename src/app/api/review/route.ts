/**
 * /api/review — open, read and close a **Review** session (ADR-0070).
 *
 * POST pins a Review snapshot of the current project and discovers its
 * candidates; GET re-reads a session; DELETE closes it and removes its
 * worktrees. Nothing here writes the project's code, Pages, Routing map or
 * branches. The session id is the only handle later requests carry, so they
 * read the pinned snapshot even if the project or its HEAD has moved.
 */

import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import { closeReviewSession, createReviewSession } from "@/lib/review/session";
import { ReviewSnapshotError, type ReviewSnapshotErrorCode } from "@/lib/review/snapshot";
import type { ReviewRequest } from "@/lib/review/types";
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

type Body = { comparison?: unknown; base?: unknown; before?: unknown; head?: unknown; cwd?: unknown };

const ref = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `Missing ${name}`);
  return value.trim();
};

function parseRequest(body: Body): ReviewRequest {
  if (body.comparison === "branch") return { comparison: "branch", base: ref(body.base, "base"), head: ref(body.head, "head") };
  if (body.comparison === "commits") return { comparison: "commits", before: ref(body.before, "before"), head: ref(body.head, "head") };
  throw new HttpError(400, 'comparison must be "branch" or "commits"');
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    const request = parseRequest(body);
    const target = await requireProjectTarget({ cwd: typeof body.cwd === "string" ? body.cwd : undefined });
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
