/**
 * POST /api/review/ask — a reviewer's follow-up about one candidate, answered
 * by an Agent reading the session's pinned worktrees (ADR-0070). The
 * conversation lives in the client; the server keeps none of it. Closing the
 * request, the session closing, or the time limit cancels the run.
 */

import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireAgent } from "@/app/api/http";
import { askAboutCandidate, REVIEW_AGENT_TIMEOUT_MS, type ReviewTurn } from "@/lib/review/explain";
import { sessionWork } from "@/lib/review/session";
import { requireCandidate, requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUESTION_CHARS = 2_000;

type Body = { session?: unknown; candidate?: unknown; question?: unknown; transcript?: unknown; agentId?: unknown; model?: unknown; effort?: unknown };
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function parseTranscript(value: unknown): ReviewTurn[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((turn) =>
    turn && typeof turn === "object" && typeof turn.question === "string" && typeof turn.answer === "string"
      ? [{ question: turn.question.slice(0, MAX_QUESTION_CHARS), answer: turn.answer.slice(0, 8_000) }]
      : [],
  );
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    const question = str(body.question)?.trim().slice(0, MAX_QUESTION_CHARS);
    if (!question) throw new HttpError(400, "Missing question");
    const session = await requireReviewSession(str(body.session) ?? null);
    const candidate = requireCandidate(session, str(body.candidate) ?? null);
    const agent = await requireAgent(str(body.agentId), str(body.model), str(body.effort));
    const work = sessionWork(session, AbortSignal.any([req.signal, AbortSignal.timeout(REVIEW_AGENT_TIMEOUT_MS)]));
    try {
      return NextResponse.json(
        await askAboutCandidate({ session, agent, candidate, question, transcript: parseTranscript(body.transcript), signal: work.signal }),
      );
    } finally {
      work.done();
    }
  });
}
