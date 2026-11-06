/**
 * POST /api/ask — one **Ask** exchange (ADR-0052).
 *
 * Blocking JSON request/response: the overlay sends the question plus its
 * bounded transcript window, CodeWiki chooses the Agent's tool channel and
 * runs the turn, and the response carries only validated grounding — page
 * links resolved against the Routing map and quotes verbatim-checked against
 * Page prose. Read-only throughout: no page, index, or registry write.
 */

import { NextResponse } from "next/server";
import { runAskTurn, type AskTurn } from "@/lib/wiki/ask/ask";
import { askRoutingEnabled } from "@/lib/wiki/ask/ask-routing";
import { OperationError } from "@/lib/outcome";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Ceiling on one Ask turn. Blocking and non-SSE, so this is the only bound;
 * generous enough for a CLI spawn plus a few tool rounds, short enough that
 * an abandoned chat tab doesn't pin an agent process for long.
 */
const ASK_TIMEOUT_MS = 3 * 60_000;

const MAX_QUESTION_CHARS = 2_000;
/** Transcript turns accepted from the wire; the window re-bounds anyway. */
const MAX_TRANSCRIPT_TURNS = 12;
const MAX_TURN_CHARS = 8_000;

type Body = {
  question?: unknown;
  transcript?: unknown;
  agentId?: unknown;
  model?: unknown;
  effort?: unknown;
  cwd?: unknown;
};

/** The transcript is client-held state; parse it defensively and re-bound
 * every field — a hostile window must not become prompt bloat. */
function parseTranscript(value: unknown): AskTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: AskTurn[] = [];
  for (const item of value.slice(-MAX_TRANSCRIPT_TURNS)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.question !== "string" || typeof record.answer !== "string") {
      continue;
    }
    const pageSlugs = Array.isArray(record.pageSlugs)
      ? record.pageSlugs.filter((s): s is string => typeof s === "string").slice(0, 8)
      : [];
    turns.push({
      question: record.question.slice(0, MAX_TURN_CHARS),
      answer: record.answer.slice(0, MAX_TURN_CHARS),
      pageSlugs,
    });
  }
  return turns;
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);

    const question =
      typeof body.question === "string"
        ? body.question.trim().slice(0, MAX_QUESTION_CHARS)
        : "";
    if (!question) throw new HttpError(400, "Missing question");

    const target = await requireProjectTarget({
      cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    });
    const { cwd, wikiDir } = target;

    const agent = await requireAgent(target, {
      agentId: typeof body.agentId === "string" ? body.agentId : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      effort: typeof body.effort === "string" ? body.effort : undefined,
    });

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
      transcript: parseTranscript(body.transcript),
      signal: cancel,
      // COD-208: a locate question asked of the frozen DeepSeek configuration
      // runs first with thinking off and an EvidencePack, and falls back once.
      routing: {
        enabled: askRoutingEnabled(),
        async createAgent(configuration, runtimePolicy) {
          // Only a resolution refusal means "no routed Agent, run as
          // chosen"; anything else is a fault the turn reports.
          return requireAgent(
            target,
            {
              agentId: configuration.agentId,
              model: configuration.model ?? undefined,
              effort: configuration.effort ?? undefined,
            },
            { runtimePolicy },
          ).catch((err: unknown) => {
            if (err instanceof OperationError) return null;
            throw err;
          });
        },
      },
    });

    if (result.status === "failed") {
      throw new HttpError(502, result.message);
    }

    return NextResponse.json({
      ...result,
      agent: {
        id: agent.id,
        model: result.configuration?.model ?? agent.model,
        effort: result.configuration?.effort ?? agent.effort,
        degradedChannel: result.degraded,
      },
    });
  });
}
