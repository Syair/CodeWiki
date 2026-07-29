import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireAgent, requireProjectTarget } from "@/app/api/http";
import { isValidSlug } from "@/lib/wiki/read";
import { refreshPages } from "@/lib/wiki/page-refresh";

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
 * page count (this repo's own is 126) or it would break that flow. Anything
 * past it is a malformed or hostile request, not a large wiki.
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
    const agent = requireAgent(body.agentId, body.model, body.effort);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    const result = await refreshPages({
      slugs: body.slugs,
      agent,
      cwd,
      wikiDir,
      abortSignal: req.signal,
    });
    return NextResponse.json(result);
  });
}
