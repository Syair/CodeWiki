import { NextResponse } from "next/server";
import { detectAgents } from "@/lib/agents";
import { listPagesWithFrontmatter } from "@/lib/wiki/read";
import { getTargetCwd } from "@/lib/wiki/target";
import {
  getState,
  isTerminal,
  newAbortController,
  resetState,
  transitionPhase,
} from "@/lib/wiki/outline-state";
import { runOutlinePipeline } from "@/lib/wiki/outline-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  cwd?: string;
};

/**
 * POST /api/outline/start
 *
 * Kicks off the survey + outline pipeline for the current project. Returns
 * the initial state snapshot immediately; clients poll /api/outline/state
 * (every ~1s) to watch the survey markdown stream in and the draft pages
 * populate when the outline agent finishes.
 *
 * 409 if a run is already in flight for this project.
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

  const cwd = body.cwd ?? (await getTargetCwd());

  const current = getState(cwd);
  if (!isTerminal(current.phase)) {
    return new Response(
      `An outline run is already in flight (phase: ${current.phase}). Cancel it first.`,
      { status: 409 },
    );
  }

  resetState(cwd);
  const controller = newAbortController(cwd);
  // Pre-transition so /state polls immediately see "surveying".
  transitionPhase(cwd, "surveying", ["idle"]);

  const existingPages = await listPagesWithFrontmatter(cwd);
  const state = getState(cwd);
  state.existingPages = existingPages;

  // Fire-and-forget; signal lives on the state map.
  void runOutlinePipeline({
    projectPath: cwd,
    agent,
    cwd,
    existingPages,
  }).catch(() => {
    // runOutlinePipeline catches its own errors → state.errorMessage.
  });
  void controller;

  return NextResponse.json(getState(cwd));
}
