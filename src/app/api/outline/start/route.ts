import { NextResponse } from "next/server";
import { createCliAgent, detectAgents } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { listPagesWithFrontmatter } from "@/lib/wiki/read";
import {
  getState,
  isTerminal,
  newAbortController,
  resetState,
  setError,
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

  const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });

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

  // Phase is already "surveying" — a throw here with no pipeline running
  // would otherwise hang the UI on that phase forever.
  let existingPages;
  try {
    existingPages = await listPagesWithFrontmatter(wikiDir);
  } catch (err) {
    const message = `Failed to list existing pages: ${err instanceof Error ? err.message : String(err)}`;
    setError(cwd, message);
    return new Response(message, { status: 500 });
  }
  const state = getState(cwd);
  state.existingPages = existingPages;

  // Fire-and-forget; signal lives on the state map. runOutlinePipeline
  // catches its own errors → state.errorMessage; this catch is the backstop
  // for anything thrown outside its try (otherwise the UI polls "surveying"
  // forever against a pipeline that died silently).
  void runOutlinePipeline({
    projectPath: cwd,
    agent: createCliAgent(agent),
    cwd,
    wikiDir,
    existingPages,
    // ADR-0022 Round 1: opt-in via env until COD-41 validates the code-graph
    // bootstrap end to end, then this becomes the default.
    useAreaBootstrap: process.env.CODEWIKI_AREA_BOOTSTRAP === "1",
  }).catch((err) => {
    console.error("[api/outline/start] Pipeline crashed:", err);
    setError(cwd, err instanceof Error ? err.message : String(err));
  });
  void controller;

  return NextResponse.json(getState(cwd));
}
