import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireAgent, requireProjectTarget } from "@/app/api/http";
import { isValidSlug } from "@/lib/wiki/read";
import { refreshPage } from "@/lib/wiki/page-refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slug: string;
  agentId: string;
  model?: string;
  effort?: string;
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd?: string;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.slug || !isValidSlug(body.slug)) {
      throw new HttpError(400, "A valid Page slug is required");
    }
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }
    const agent = await requireAgent(body.agentId, body.model, body.effort);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    const result = await refreshPage({
      slug: body.slug,
      agent,
      cwd,
      wikiDir,
      // The web app acts for the person using it (ADR-0059).
      authority: "human",
      abortSignal: req.signal,
    });
    return NextResponse.json(result);
  });
}
