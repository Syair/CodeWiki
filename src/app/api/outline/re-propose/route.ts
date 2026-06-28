import { NextResponse } from "next/server";
import { createCliAgent, detectAgents } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import {
  getState,
  newAbortController,
  patchState,
  transitionPhase,
} from "@/lib/wiki/outline-state";
import { runOutlinePipeline } from "@/lib/wiki/outline-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
};

/**
 * POST /api/outline/re-propose
 *
 * Re-runs only the Outline agent (not the Survey) using the existing survey
 * markdown. Cheap re-roll for "the proposed pages aren't right" without
 * burning another full Survey pass. ADR-0011 §"Two-agent pipeline".
 */
export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.agentId) return new Response("Missing agentId", { status: 400 });

  const agent = detectAgents().find((a) => a.id === body.agentId);
  if (!agent) return new Response("Unknown agentId", { status: 404 });
  if (!agent.available) {
    return new Response(`Agent "${agent.id}" not on PATH`, { status: 409 });
  }

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const state = getState(cwd);
  if (state.phase !== "review" && state.phase !== "error") {
    return new Response(
      `Cannot re-propose in phase "${state.phase}". Re-propose is only valid from review or error.`,
      { status: 409 },
    );
  }
  if (!state.surveyMarkdown) {
    return new Response(
      "No survey markdown available — run /api/outline/start first.",
      { status: 409 },
    );
  }

  newAbortController(cwd);
  // Wipe the prior draft + outline output but keep survey + existingPages.
  patchState(cwd, {
    draftPages: [],
    outlineStdout: "",
    outlineAttempt: 0,
    outlineErrors: [],
    errorMessage: undefined,
  });
  transitionPhase(cwd, "outlining", ["review", "error"]);

  void runOutlinePipeline({
    projectPath: cwd,
    agent: createCliAgent(agent),
    cwd,
    wikiDir,
    existingPages: state.existingPages,
    outlineOnly: true,
  }).catch(() => {});

  return NextResponse.json(getState(cwd));
}
