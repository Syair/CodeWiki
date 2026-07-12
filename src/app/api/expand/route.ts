/**
 * POST /api/expand — the agent-facing expand endpoint (ADR-0014).
 *
 * Retrieve-or-generate, blocking, non-SSE (a plain JSON request/response suits
 * an agent's tool-call model better than an event stream). The retrieve →
 * lock → re-check → generate flow lives in `expandConcept` (ADR-0020), shared
 * with the live MCP endpoint so both run one dedup race-free path over one
 * generation budget. This route only resolves the Agent and maps the outcome
 * onto HTTP.
 */

import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { expandConcept } from "@/lib/wiki/expand-service";
import { handle, HttpError, parseJson, requireAgent } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  concept?: string;
  /** Forest parent's page id — the page the agent was reading when it hit a gap. */
  parentId?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  /** Target codebase (the calling repo). Defaults to the registry's current. */
  cwd?: string;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);

    const concept = body.concept?.trim();
    if (!concept) throw new HttpError(400, "Missing concept");

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });

    // Resolve the generation Agent up front (requested, else first available);
    // expandConcept only uses it on a real generation.
    const agent = requireAgent(body.agentId, body.model);

    const outcome = await expandConcept({
      cwd,
      wikiDir,
      concept,
      parentId: body.parentId ?? null,
      agent,
    });

    switch (outcome.status) {
      case "exists":
        return Response.json({
          status: "exists",
          score: outcome.score,
          page: outcome.page,
        });
      case "created":
        return Response.json({ status: "created", page: outcome.page });
      case "busy":
        // Another expand holds the global lock; the caller may retry.
        return Response.json({ status: "busy" }, { status: 409 });
      case "rate-limited":
        return Response.json(
          { status: "rate-limited", retryAfterMs: outcome.retryAfterMs },
          {
            status: 429,
            headers: {
              "Retry-After": String(Math.ceil(outcome.retryAfterMs / 1000)),
            },
          },
        );
      case "generation-failed":
        return Response.json(
          { status: "error", phase: outcome.phase, errors: outcome.errors },
          { status: 500 },
        );
    }
  });
}
