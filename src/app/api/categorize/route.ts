import { NextResponse } from "next/server";
import { runCategorization } from "@/lib/wiki/categorize-run";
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
 * HTTP adapter over `runCategorization` — the same operation `pnpm categorize`
 * runs, including its git precondition and the role migration that has to
 * precede the Agent (COD-173). The operation writes Pages and the derived
 * Routing map directly to the selected project's wiki; git remains the undo.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }

    const agent = await requireAgent(body.agentId, body.model, body.effort);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });

    const run = await runCategorization({ cwd, wikiDir, agent, signal: req.signal });
    if (!run.ok) throw new HttpError(409, run.message);
    if (!run.rebalance.ok) throw new HttpError(409, run.rebalance.error);

    return NextResponse.json({ ok: true, result: run.rebalance });
  });
}
