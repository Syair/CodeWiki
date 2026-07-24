import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireAgent } from "@/app/api/http";
import { isValidSlug } from "@/lib/wiki/read";
import { refreshPages } from "@/lib/wiki/page-refresh";
import { resolveAppWikiTarget } from "@/lib/wiki/target";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slugs: string[];
  agentId: string;
  model?: string;
  cwd?: string;
};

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
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }
    const agent = requireAgent(body.agentId, body.model);
    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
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
