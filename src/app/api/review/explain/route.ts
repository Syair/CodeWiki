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
import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { DefaultAgentSelectionFields } from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { cancelExplanation, explainInSession } from "@/lib/review/explain";
import { requireCandidate, requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({ session: z.string(), candidate: z.string(), ...DefaultAgentSelectionFields });

export async function POST(req: Request) {
  return handle(async () => {
    const { session: id, candidate: candidateId, ...selection } = await parseBody(req, BodySchema);
    const session = await requireReviewSession(id);
    const candidate = requireCandidate(session, candidateId);
    // The Agent's capacity and telemetry are those of the project the review was opened on.
    const agent = await requireProjectAgent(session.target, selection);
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
