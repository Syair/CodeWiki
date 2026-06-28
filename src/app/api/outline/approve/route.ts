import { NextResponse } from "next/server";
import { z } from "zod";
import { createCliAgent, detectAgents } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import {
  getState,
  newAbortController,
  patchState,
  setError,
  transitionPhase,
  type BatchPageState,
} from "@/lib/wiki/outline-state";
import { runBatch } from "@/lib/wiki/outline-batch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  pageIds: z.array(z.string().min(1)).min(1),
});

/**
 * POST /api/outline/approve
 *
 * Accepts the subset of draft pages the user wants to generate, seeds the
 * batch queue, transitions phase → "batching", and kicks off the bounded-
 * concurrency runner. Returns the post-seed snapshot immediately.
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
    return NextResponse.json(
      {
        error: "Invalid body",
        issues: parsed.error.issues.map(
          (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
        ),
      },
      { status: 400 },
    );
  }
  const { agentId, pageIds } = parsed.data;

  const agent = detectAgents().find((a) => a.id === agentId);
  if (!agent) return new Response("Unknown agentId", { status: 404 });
  if (!agent.available) {
    return new Response(`Agent "${agent.id}" not on PATH`, { status: 409 });
  }

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const state = getState(cwd);
  if (state.phase !== "review") {
    return new Response(
      `Cannot approve in phase "${state.phase}".`,
      { status: 409 },
    );
  }

  const wanted = new Set(pageIds);
  const seeded: BatchPageState[] = state.draftPages
    .filter((p) => wanted.has(p.id))
    .map((p) => ({
      id: p.id,
      title: p.title,
      type: p.type,
      topic: p.topic,
      status: "queued",
      stdout: "",
      attempts: 0,
    }));

  if (seeded.length === 0) {
    return new Response("No matching draft pages to approve", { status: 400 });
  }

  patchState(cwd, { batch: seeded });
  newAbortController(cwd);
  transitionPhase(cwd, "batching", ["review"]);

  // Fire-and-forget. PlanShell polls /state to watch progress. The catch is
  // the backstop for throws outside runBatch's per-page handling — without
  // it the UI polls "batching" forever against a runner that died silently.
  void runBatch({ projectPath: cwd, agent: createCliAgent(agent), cwd, wikiDir }).catch((err) => {
    console.error("[api/outline/approve] Batch runner crashed:", err);
    setError(cwd, err instanceof Error ? err.message : String(err));
  });

  return NextResponse.json(getState(cwd));
}
