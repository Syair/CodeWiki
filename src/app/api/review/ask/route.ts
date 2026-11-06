/**
 * POST /api/review/ask — a reviewer's follow-up about one candidate, answered
 * by an Agent reading the session's pinned worktrees (ADR-0070). The
 * conversation lives in the client; the server keeps none of it. Closing the
 * request, the session closing, or the time limit cancels the run.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { DefaultAgentSelectionFields } from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { askAboutCandidate, REVIEW_AGENT_TIMEOUT_MS, type ReviewTurn } from "@/lib/review/explain";
import { sessionWork } from "@/lib/review/session";
import { requireCandidate, requireReviewSession } from "../session-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUESTION_CHARS = 2_000;

const BodySchema = z.object({
  session: z.string(),
  candidate: z.string(),
  question: z
    .string()
    .transform((question) => question.trim().slice(0, MAX_QUESTION_CHARS))
    .pipe(z.string().min(1, "Missing question")),
  /** Read leniently by {@link parseTranscript}: a malformed turn is dropped, not refused. */
  transcript: z.unknown().optional(),
  ...DefaultAgentSelectionFields,
});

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
    const { session: id, candidate: candidateId, question, transcript, ...selection } = await parseBody(req, BodySchema);
    const session = await requireReviewSession(id);
    const candidate = requireCandidate(session, candidateId);
    const agent = await requireProjectAgent(session.target, selection);
    const work = sessionWork(session, AbortSignal.any([req.signal, AbortSignal.timeout(REVIEW_AGENT_TIMEOUT_MS)]));
    try {
      return NextResponse.json(
        await askAboutCandidate({ session, agent, candidate, question, transcript: parseTranscript(transcript), signal: work.signal }),
      );
    } finally {
      work.done();
    }
  });
}
