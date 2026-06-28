import { NextResponse } from "next/server";
import { z } from "zod";
import { createCliAgent, detectAgents } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import {
  getState,
  newAbortController,
  patchBatchPage,
} from "@/lib/wiki/outline-state";
import { retryOnePage } from "@/lib/wiki/outline-batch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  pageId: z.string().min(1),
});

/**
 * POST /api/outline/retry
 *
 * Re-runs one failed batch page in place. Allowed while phase is "summary"
 * (typical case after partial failure) or "batching" (if the user clicks
 * retry on a page that failed mid-batch). The failed row transitions back
 * to running visually without leaving /wiki/plan per ADR-0011.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return new Response("Invalid body", { status: 400 });
  }
  const { agentId, pageId } = parsed.data;

  const agent = detectAgents().find((a) => a.id === agentId);
  if (!agent) return new Response("Unknown agentId", { status: 404 });
  if (!agent.available) {
    return new Response(`Agent "${agent.id}" not on PATH`, { status: 409 });
  }

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const state = getState(cwd);
  if (state.phase !== "summary" && state.phase !== "batching") {
    return new Response(
      `Cannot retry in phase "${state.phase}".`,
      { status: 409 },
    );
  }
  const page = state.batch.find((p) => p.id === pageId);
  if (!page) return new Response("Batch page not found", { status: 404 });
  if (page.status !== "failed") {
    return new Response(
      `Page is not in "failed" status (currently: ${page.status})`,
      { status: 409 },
    );
  }

  // Ensure the project has a live AbortController for the retry run.
  newAbortController(cwd);

  // Fire-and-forget; polling sees the transition. The catch puts the row
  // back into "failed" — otherwise an unexpected throw leaves it spinning
  // on "running" forever.
  void retryOnePage({ projectPath: cwd, pageId, agent: createCliAgent(agent), cwd, wikiDir }).catch((err) => {
    console.error(`[api/outline/retry] Retry of "${pageId}" crashed:`, err);
    patchBatchPage(cwd, pageId, {
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      finishedAt: new Date().toISOString(),
    });
  });

  return NextResponse.json(getState(cwd));
}
