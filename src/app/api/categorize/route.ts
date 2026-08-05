import { NextResponse } from "next/server";
import { ensureRoles, writeRoutingMap } from "@/lib/wiki/routing-map";
import { rebalanceCategories } from "@/lib/wiki/category-service";
import { systemGit } from "@/lib/git";
import {
  handle,
  HttpError,
  parseJson,
  requireAgent,
  requireProjectTarget,
} from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  model?: string;
  effort?: string;
  /** Target codebase. Must name a registered project when supplied. */
  cwd?: string;
};

/**
 * POST /api/categorize
 *
 * Runs the same agent-backed Category rebalance as `pnpm categorize`, using
 * the feature-scoped selection sent by the Model Setup UI. The operation writes
 * pages and the derived routing map directly to the selected project's wiki;
 * git remains the user's undo.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }

    const agent = await requireAgent(body.agentId, body.model, body.effort);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    const sha = await systemGit.headSha(cwd);
    if (!sha) {
      throw new HttpError(
        409,
        "Categorization requires a git repository with a HEAD commit",
      );
    }

    // Keep this migration step aligned with the CLI. It makes legacy overview
    // pages explicit Areas before the agent sees the top-level candidate set.
    await ensureRoles(wikiDir);
    const result = await rebalanceCategories({
      wikiDir,
      agent,
      sha,
      cwd,
      signal: req.signal,
    });

    if (!result.ok) throw new HttpError(409, result.error);

    // The category writer updates pages; this cache rebuild makes the sidebar
    // and readers observe the new forest immediately after the response.
    if (result.status === "applied") await writeRoutingMap(wikiDir);

    return NextResponse.json({ ok: true, result });
  });
}
