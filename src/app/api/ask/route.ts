/**
 * POST /api/ask — one **Ask** exchange.
 *
 * Blocking JSON request/response: the overlay sends the question plus its
 * bounded transcript window, CodeWiki chooses the Agent's tool channel and
 * runs the turn, and the response carries only validated grounding — page
 * links resolved against the Routing map and quotes verbatim-checked against
 * Page prose. Read-only throughout: no page, index, or registry write.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { parseAskTranscript, runAskTurn, type AskResponse } from "@/lib/wiki/ask/ask";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { DefaultAgentSelectionFields, requireProjectTarget } from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import {
  MAX_ASK_QUESTION_CHARS, runWorkspaceAskTurn, WorkspaceAskContextSchema, WorkspaceAskScopeSchema,
} from "@/lib/wiki/ask/workspace-ask";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Ceiling on one Ask turn. Blocking and non-SSE, so this is the only bound;
 * generous enough for a CLI spawn plus a few tool rounds, short enough that
 * an abandoned chat tab doesn't pin an agent process for long.
 */
const ASK_TIMEOUT_MS = 3 * 60_000;

const turnFields = {
  question: z
    .string()
    .transform((question) => question.trim().slice(0, MAX_ASK_QUESTION_CHARS))
    .pipe(z.string().min(1, "Missing question")),
  /** Read leniently by {@link parseAskTranscript}: a malformed turn is dropped, not refused. */
  transcript: z.unknown().optional(),
  ...DefaultAgentSelectionFields,
};

const BodySchema = z.union([
  z.strictObject({ ...turnFields, scope: WorkspaceAskScopeSchema, context: WorkspaceAskContextSchema.optional() }),
  z.object({ ...turnFields, scope: z.strictObject({ kind: z.literal("project") }).optional() }),
]);

// Includes a full legacy transcript even if every character needs a JSON escape.
const MAX_BODY_BYTES = 768 * 1024;
const BODY_TIMEOUT_MS = 15_000;

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, BodySchema, { bytes: MAX_BODY_BYTES, timeMs: BODY_TIMEOUT_MS });
    const { question, transcript, scope, agentId, model, effort } = body;
    const selection = { agentId, model, effort };
    if (scope?.kind === "workspace") {
      const result = await runWorkspaceAskTurn({
        scope, question, transcript, context: "context" in body ? body.context : undefined,
        selection, signal: req.signal,
      });
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    }
    const target = await requireProjectTarget(req);
    const { cwd, wikiDir } = target;
    const agent = await requireProjectAgent(target, selection);

    // Cancel on disconnect or ceiling — an abandoned chat must not leave an
    // agent running (same discipline as /api/generate).
    const cancel = AbortSignal.any([
      req.signal,
      AbortSignal.timeout(ASK_TIMEOUT_MS),
    ]);

    const result = await runAskTurn({
      agent,
      cwd,
      wikiDir,
      question,
      transcript: parseAskTranscript(transcript),
      signal: cancel,
    });

    if (result.status === "failed") {
      throw new HttpError(502, result.message);
    }

    return NextResponse.json({
      ...result,
      ...(scope && { scope }),
      agent: { id: agent.id, model: agent.model, effort: agent.effort },
    } satisfies AskResponse);
  });
}
