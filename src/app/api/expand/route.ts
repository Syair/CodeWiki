/**
 * POST /api/expand — the agent-facing expand endpoint (ADR-0014).
 *
 * Retrieve-or-generate, blocking, non-SSE (a plain JSON request/response suits
 * an agent's tool-call model better than an event stream). The retrieve →
 * lock → re-check → generate flow lives in `expandConcept` (ADR-0020), shared
 * with the live MCP endpoint so both run one dedup race-free path over one
 * generation budget. This route only resolves the Agent, bounds the run, and
 * maps the outcome onto HTTP.
 */

import { expandConcept } from "@/lib/wiki/expand-service";
import { generatePage } from "@/lib/wiki/generate-page";
import { handle, HttpError, parseJson, requireAgent, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Ceiling on one expand generation. Blocking and non-SSE means the caller has
 * no cancel affordance, and the agent CLI has no timeout of its own — so this
 * is the only bound on the run. Comfortably longer than a real generation
 * (~1 minute) and comfortably shorter than the expand lock's 10-minute TTL, so
 * a wedged child is killed and the lock *released* rather than broken out from
 * under a process that is still alive and still writing.
 */
const GENERATION_TIMEOUT_MS = 5 * 60_000;

type Body = {
  concept?: string;
  /** Forest parent's page id — the page the agent was reading when it hit a gap. */
  parentId?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  effort?: string;
  /**
   * Target codebase (the calling repo). Defaults to the registry's current.
   * Must name a *registered* project — it is where the agent is spawned and
   * where the page is written — so an unknown path is a 409.
   */
  cwd?: string;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);

    const concept = body.concept?.trim();
    if (!concept) throw new HttpError(400, "Missing concept");

    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });

    // Resolve the generation Agent up front (requested, else first available);
    // expandConcept only uses it on a real generation.
    const agent = await requireAgent(body.agentId, body.model, body.effort);

    // The generator is a parameter of the critical section, so this is where a
    // *cancellable* one is supplied: the child is SIGTERMed when the caller
    // disconnects or the ceiling above trips, and the lock is released on the
    // way out. Without it an abandoned request leaves an agent running against
    // the user's repo that still writes a page nobody asked for any more.
    const cancel = AbortSignal.any([
      req.signal,
      AbortSignal.timeout(GENERATION_TIMEOUT_MS),
    ]);

    const outcome = await expandConcept({
      cwd,
      wikiDir,
      concept,
      parentId: body.parentId ?? null,
      agent,
      generate: (options) => generatePage({ ...options, abortSignal: cancel }),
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
          // A cancelled run is the ceiling (or a vanished caller), not a bug in
          // the server — 504 tells a tool-call caller "too slow, retry".
          { status: outcome.phase === "cancelled" ? 504 : 500 },
        );
    }
  });
}
