import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireAgent } from "@/app/api/http";
import { isValidSlug } from "@/lib/wiki/read";
import { refreshPage } from "@/lib/wiki/page-refresh";
import { resolveAppWikiTarget } from "@/lib/wiki/target";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slug: string;
  agentId: string;
  model?: string;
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
    const agent = requireAgent(body.agentId, body.model);
    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    const result = await refreshPage({
      slug: body.slug,
      agent,
      cwd,
      wikiDir,
      abortSignal: req.signal,
    });
    return NextResponse.json(result);
  });
}
