import { NextResponse } from "next/server";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";
import { isValidSlug } from "@/lib/wiki/store/read";
import {
  cancelRefreshRun,
  getRefreshRun,
  startRefreshRun,
} from "@/lib/wiki/refresh/refresh-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slugs: string[];
  agentId: string;
  model?: string;
  effort?: string;
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd?: string;
};

/**
 * Sanity bound, not a policy limit. Every slug costs an agent generation, and
 * this body is caller-supplied, so an unbounded list is an unbounded run. The
 * legitimate caller is the drift dashboard's "refresh all stale", which sends
 * one slug per stale Page — so the bound has to sit far above a real wiki's
 * page count (this repo's own is in the low hundreds) or it would break that
 * flow. Anything past it is a malformed or hostile request, not a large wiki.
 */
const MAX_SLUGS = 500;

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (
      !Array.isArray(body.slugs) ||
      body.slugs.length === 0 ||
      body.slugs.some((slug) => typeof slug !== "string" || !isValidSlug(slug))
    ) {
      throw new HttpError(400, "At least one valid Page slug is required");
    }
    if (body.slugs.length > MAX_SLUGS) {
      throw new HttpError(400, `At most ${MAX_SLUGS} Pages can be refreshed in one run`);
    }
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }
    const target = await requireProjectTarget({ cwd: body.cwd });
    const agent = await requireAgent(target, body);
    const { cwd, wikiDir } = target;
    const started = startRefreshRun({
      slugs: body.slugs,
      agent,
      cwd,
      wikiDir,
      // The web app acts for the person using it (ADR-0059).
      authority: "human",
    });
    if (!started.ok) {
      throw new HttpError(409, "A Page refresh run is already in progress");
    }
    return NextResponse.json(started.snapshot, { status: 202 });
  });
}

/** Latest process-owned run for this project; survives browser reloads. */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget({
      cwd: url.searchParams.get("cwd") ?? undefined,
    });
    return NextResponse.json({ run: getRefreshRun(cwd) });
  });
}

/** Cancellation is explicit: a request disconnect does not stop the run. */
export async function DELETE(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget({
      cwd: url.searchParams.get("cwd") ?? undefined,
    });
    return NextResponse.json({ run: cancelRefreshRun(cwd) });
  });
}
