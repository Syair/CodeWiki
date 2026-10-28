/**
 * /api/review/explain — the Agent's explanation of one candidate (ADR-0070).
 *
 * POST runs it, or joins the run already going for the same Agent
 * configuration and candidate; the workbench asks for the first three
 * candidates on its own and for any other on a click. An Agent failure is
 * answered as a result with `status: "failed"`, not an HTTP error, so the
 * workbench can show it beside the candidate. DELETE cancels the runs for one
 * candidate. Nothing here writes the project.
 */

import { NextResponse } from "next/server";
import { handle, parseJson, requireAgent } from "@/app/api/http";
import { cancelExplanation, explainInSession } from "@/lib/review/explain";
import { requireCandidate, requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = { session?: unknown; candidate?: unknown; agentId?: unknown; model?: unknown; effort?: unknown };
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    const session = await requireReviewSession(str(body.session) ?? null);
    const candidate = requireCandidate(session, str(body.candidate) ?? null);
    const agent = await requireAgent(str(body.agentId), str(body.model), str(body.effort));
    return NextResponse.json(await explainInSession(session, agent, candidate));
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const params = new URL(req.url).searchParams;
    const session = await requireReviewSession(params.get("session"));
    const candidate = requireCandidate(session, params.get("candidate"));
    return NextResponse.json({ cancelled: cancelExplanation(session, candidate.id) });
  });
}
