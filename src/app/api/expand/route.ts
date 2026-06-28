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

import { createCliAgent, detectAgents } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { expandConcept } from "@/lib/wiki/expand-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  concept?: string;
  /** Forest parent's page id — the page the agent was reading when it hit a gap. */
  parentId?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** Target codebase (the calling repo). Defaults to the registry's current. */
  cwd?: string;
};

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const concept = body.concept?.trim();
  if (!concept) return Response.json({ error: "Missing concept" }, { status: 400 });

  const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });

  // Resolve the generation Agent up front (requested, else first available).
  // Mirrors prior behaviour; expandConcept only uses it on a real generation.
  const agents = detectAgents();
  const agent = body.agentId
    ? agents.find((a) => a.id === body.agentId)
    : agents.find((a) => a.available);
  if (!agent) {
    return Response.json(
      { error: body.agentId ? "Unknown agentId" : "No agent available on PATH" },
      { status: 409 },
    );
  }
  if (!agent.available) {
    return Response.json({ error: `Agent "${agent.id}" not on PATH` }, { status: 409 });
  }

  const outcome = await expandConcept({
    cwd,
    wikiDir,
    concept,
    parentId: body.parentId ?? null,
    agent: createCliAgent(agent),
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
}
